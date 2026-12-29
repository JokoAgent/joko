import { create } from "@bufbuild/protobuf";
import {
  decodeModelSpeed, encodeModelSpeed, MODEL_REASONING_EFFORTS,
  TaskControlPeerQueueBlockSchema, TaskControlPeerRuntimePatchSchema, TaskControlPeerRuntimeSchema,
  type TaskControlPeerQueueBlock,
  type TaskControlPeerRequest, type TaskControlPeerRuntime, type TaskControlPeerRuntimePatch,
  type TaskControlPeerRuntimeProfile
} from "@joko/contracts";
import type { OperationalStore, QueueItemRecord } from "@joko/store";

import type { SessionHost, SessionRuntimeMutationResult } from "./session-host.js";
import type { SessionRuntimePatch, SessionRuntimeProfile } from "./session-runtime-control.js";
import { activeTurn } from "./task-history-list.js";
import { taskStopState } from "./task-turn-stop.js";
import { isSharedQueueItemVisible } from "./task-sharing-visibility.js";
import { boundTaskModelGroupId, clearTaskModelGroupBinding } from "./task-model-groups.js";
import { SessionHelperError } from "./session-helper-error.js";

export const helperQueueStates = ["accepted", "dispatching", "backend_accepted", "dispatch_unknown"] as const;
const blockCodes = ["PROVIDER_GROUP_UNAVAILABLE", "NOT_FOUND", "STARTUP_FAILED", "DISPATCH_UNKNOWN"];

export function validQueueBlock(block: TaskControlPeerQueueBlock) {
  return !block.$unknown?.length && blockCodes.includes(block.code)
    && /^[^\s\u0000-\u001f\u007f]{1,256}$/u.test(block.queueItemId);
}

/** Recovery refers to the current durable head, never to a previous failed run. */
export function queueHeadBlock(store: OperationalStore, head: QueueItemRecord | undefined) {
  if (!head || head.held || !isSharedQueueItemVisible(store, head)) return;
  const code = head.state === "dispatch_unknown" ? "DISPATCH_UNKNOWN" : head.state === "accepted" ? head.error?.code : undefined;
  if (!code || !blockCodes.includes(code) || code === "PROVIDER_GROUP_UNAVAILABLE" && head.error?.retryAt === undefined) return;
  return create(TaskControlPeerQueueBlockSchema, { queueItemId: head.id, code });
}

export function queueBlockPayload(block: TaskControlPeerQueueBlock) {
  return { code: block.code, queued_message_id: block.queueItemId,
    next_action: block.code === "DISPATCH_UNKNOWN" ? "get_chat_history" : "list_session_queue" };
}

export type RuntimeCommand = Extract<TaskControlPeerRequest["change"], { case: "readRuntime" | "setRuntime" }>;
export interface HelperRuntimePatch extends SessionRuntimePatch {
  readonly providerDeviceId?: string;
  readonly modelGroup?: string | null;
}
type RuntimeHost = Pick<SessionHost, "getSessionRuntimeControl" | "setSessionRuntimeControl" | "sessionRuntimeFallbackEnabled">
  & Partial<Pick<SessionHost, "taskModelComputers" | "selectRuntimeModelGroup" | "detachRuntimeModelGroup">>;
const safe = BigInt(Number.MAX_SAFE_INTEGER);
const stamp = (value: bigint) => value > 0n && value <= 8_640_000_000_000_000n;
const id = (value: string) => value.length > 0 && value.length <= 256 && value.trim() === value && !/[\0-\x1f\x7f]/u.test(value);

export function runtimeCommand(generation: number, patch: HelperRuntimePatch): RuntimeCommand {
  return { case: "setRuntime", value: create(TaskControlPeerRuntimePatchSchema, {
    expectedGeneration: BigInt(generation), backendId: patch.backendId, modelId: patch.modelId, effort: patch.effort,
    providerDeviceId: patch.providerDeviceId,
    groupAction: patch.modelGroup === undefined ? undefined : patch.modelGroup === null
      ? { case: "detachModelGroup", value: true } : { case: "modelGroupId", value: patch.modelGroup },
    provider: patch.providerId === undefined ? undefined : patch.providerId === null
      ? { case: "defaultProvider", value: true } : { case: "providerId", value: patch.providerId },
    speed: patch.fastMode === undefined ? undefined : patch.fastMode === "ultrafast"
      ? { case: "ultrafast", value: true } : { case: "fastMode", value: patch.fastMode }
  }) };
}

export function validRuntimePatch(input: TaskControlPeerRuntimePatch): boolean {
  const direct = input.backendId !== undefined || input.provider.case !== undefined || input.modelId !== undefined || input.providerDeviceId !== undefined;
  const group = input.groupAction;
  return !input.$unknown?.length && input.expectedGeneration !== undefined && input.expectedGeneration >= 0n && input.expectedGeneration < safe
    && (direct || group.case !== undefined || input.effort !== undefined || input.speed.case !== undefined)
    && (input.providerDeviceId === undefined || input.providerDeviceId === "local")
    && (!group.case || !direct && (group.case === "modelGroupId" ? id(group.value) && !group.value.includes("::")
      : group.value && input.effort === undefined && !input.speed.case))
    && (input.backendId === undefined || id(input.backendId) && !input.backendId.includes("::"))
    && (input.provider.case === undefined || (input.provider.case === "providerId" ? id(input.provider.value) : input.provider.value))
    && (input.modelId === undefined || id(input.modelId))
    && (input.effort === undefined || MODEL_REASONING_EFFORTS.some(level => level === input.effort))
    && (input.speed.case !== "ultrafast" || input.speed.value);
}

export function runtimePatch(input: TaskControlPeerRuntimePatch): HelperRuntimePatch {
  return {
    ...(input.providerDeviceId !== undefined && { providerDeviceId: input.providerDeviceId }),
    ...(input.groupAction.case && { modelGroup: input.groupAction.case === "modelGroupId" ? input.groupAction.value : null }),
    ...(input.backendId !== undefined && { backendId: input.backendId }),
    ...(input.provider.case && { providerId: input.provider.case === "providerId" ? input.provider.value : null }),
    ...(input.modelId !== undefined && { modelId: input.modelId }),
    ...(input.effort !== undefined && { effort: input.effort }),
    ...(input.speed.case && { fastMode: input.speed.case === "ultrafast" ? "ultrafast" : input.speed.value })
  };
}

type RuntimeDirectory = Pick<RuntimeHost, "taskModelComputers">;
function profile(value?: SessionRuntimeProfile, host?: RuntimeDirectory) {
  return value && { backendId: value.backendId, providerDeviceId: host?.taskModelComputers?.location(value.backendId).device ?? "local", selection: {
    model: { modelId: value.modelId, providerId: value.providerId }, effortId: value.effort ?? "", ...encodeModelSpeed(value.fastMode)
  } };
}

function selection(runtime: Omit<SessionRuntimeMutationResult, "status">, host?: RuntimeDirectory) {
  return { generation: BigInt(runtime.generation), effective: profile(runtime.effective, host),
    ...(runtime.pending && { pending: profile(runtime.pending.profile, host), pendingGeneration: BigInt(runtime.pending.generation),
      pendingSource: runtime.pending.source }) };
}

export function readRuntime(store: OperationalStore, host: Pick<RuntimeHost, "getSessionRuntimeControl" | "sessionRuntimeFallbackEnabled" | "taskModelComputers">,
  sessionId: string): TaskControlPeerRuntime {
  const task = store.getSession(sessionId).descriptor;
  const active = activeTurn(store, sessionId)?.descriptor;
  const head = store.listQueueItems({ sessionId, states: helperQueueStates, limit: 1 })[0];
  const latest = active ?? (head ? store.getRun(head.runId) : store.listRuns({ sessionId, limit: 1 })[0])?.descriptor;
  const backend = store.getBackend(task.backendId).descriptor;
  const last = store.listEvents({ sessionId, order: "desc", limit: 1 })[0];
  const runtime = host.getSessionRuntimeControl(sessionId);
  const control = store.getQueueControl(sessionId);
  const queueBlock = queueHeadBlock(store, head);
  const phase = task.deletedAt !== undefined ? "deleted" : task.archived ? "archived"
    : active ? active.state === "waiting" ? "needs-interaction" : "running"
    : latest?.state === "failed" ? "failed" : latest?.state === "completed" || latest?.state === "aborted" ? "completed"
    : latest?.state === "queued" ? "queued" : "idle";
  const modelGroupId = boundTaskModelGroupId(store, sessionId, runtime.pending?.profile ?? runtime.effective);
  return create(TaskControlPeerRuntimeSchema, { sessionId, modelGroupId, ...selection(runtime, host), result: { case: "state", value: {
    baseline: profile(runtime.baseline, host), phase, source: latest?.source ?? "user", attention: task.attention?.kind,
    turnGeneration: BigInt(task.binding.generation), startedAtMs: latest?.startedAt === undefined ? undefined : BigInt(latest.startedAt),
    lastActivityAtMs: BigInt(last?.emittedAt ?? task.updatedAt), activeState: active?.state,
    gracefulStopState: !active ? "idle" : taskStopState(store, active.id, active.activeAttemptId, task.binding.generation)
      ?? (backend.capabilities.get("turn.graceful_stop")?.supported ? "available" : "unsupported"),
    handoffState: runtime.handoffState, fallbackEnabled: host.sessionRuntimeFallbackEnabled(sessionId),
    queuePaused: control.paused, executionPaused: control.executionPaused, queueBlock
  } } });
}

export function appliedRuntime(sessionId: string, result: SessionRuntimeMutationResult & { detached?: boolean },
  host?: RuntimeDirectory, modelGroupId?: string) {
  return create(TaskControlPeerRuntimeSchema, { sessionId, modelGroupId, detached: result.detached, ...selection(result, host), result: { case: "effectiveBoundary",
    value: result.effectiveBoundary ?? (result.status === "deferred" ? "next_turn" : "immediate") } });
}

/** A receiving task service can select only its own models. A local owner
 * may separately name a live computer or accepted share from its directory. */
export async function applyHelperRuntime(store: OperationalStore, host: RuntimeHost, sessionId: string, expectedGeneration: number,
  input: HelperRuntimePatch, check: () => void, signal?: AbortSignal, controller?: string) {
  const { modelGroup, providerDeviceId, ...patch } = input;
  const unavailable = () => new SessionHelperError("ROUTE_UNAVAILABLE", "Choose one available model on the authorized computer.");
  check();
  const snapshot = host.getSessionRuntimeControl(sessionId);
  if (snapshot.generation !== expectedGeneration) throw new SessionHelperError("CONFLICT", "The task runtime changed. Read it again.");
  let result: SessionRuntimeMutationResult & { detached?: boolean };
  if (modelGroup === null) {
    if (!host.detachRuntimeModelGroup) throw unavailable();
    result = await host.detachRuntimeModelGroup(sessionId, expectedGeneration, check);
  } else if (modelGroup !== undefined) {
    if (!host.selectRuntimeModelGroup) throw unavailable();
    result = await host.selectRuntimeModelGroup({ sessionId, groupId: modelGroup, expectedGeneration, signal,
      effort: patch.effort, fastMode: patch.fastMode, assertAuthority: check, modelController: controller ? () => controller : undefined });
  } else {
    const models = host.taskModelComputers;
    const base = snapshot.pending?.profile ?? snapshot.effective;
    const backendId = patch.backendId ?? base?.backendId;
    const backend = backendId && store.getBackend(backendId).descriptor;
    const hosted = backend && backend.adapterKind === "hosted";
    if (patch.backendId && !patch.modelId) {
      if (backend && (hosted ? models?.location(backend.id).engine : backend.adapterKind) === "plugin-acp" && patch.providerId) {
        Object.assign(patch, { modelId: "default" });
      } else throw new SessionHelperError("INVALID_ARGS", "Choose a model when changing the task Backend.");
    }
    let assertAuthority = check;
    let proof: ReturnType<NonNullable<RuntimeHost["taskModelComputers"]>["capture"]>["proof"] | undefined;
    if (providerDeviceId !== undefined || hosted) {
      if (!models || !backendId) throw unavailable();
      const current = models.location(backendId);
      const device = providerDeviceId ?? current.device;
      if (device !== "local" && !controller || patch.backendId && providerDeviceId && current.device !== device) throw unavailable();
      const selected = models.select(controller ?? "", device, patch, base);
      const source = device === "local" ? undefined : models.capture(controller!, selected.route);
      proof = source?.proof;
      if (providerDeviceId !== undefined) Object.assign(patch, selected.route);
      assertAuthority = () => { check(); selected.check(); source?.check(); };
    }
    result = await host.setSessionRuntimeControl({ sessionId, expectedGeneration, patch, modelSource: proof,
      assertAuthority, allowNativeProviderHandoff: !!controller || providerDeviceId !== undefined,
      bindRuntimeGroup: () => clearTaskModelGroupBinding(store, sessionId) });
  }
  check();
  return appliedRuntime(sessionId, result, host, boundTaskModelGroupId(store, sessionId, result.pending?.profile ?? result.effective));
}

function validProfile(value: TaskControlPeerRuntimeProfile) {
  const item = value.selection, model = item?.model;
  return !value.$unknown?.length && id(value.backendId) && /^[A-Za-z0-9_.:-]{1,128}$/u.test(value.providerDeviceId)
    && !!item && !item.$unknown?.length && !!model && !model.$unknown?.length
    && id(model.providerId) && id(model.modelId) && (!item.effortId || id(item.effortId)) && !(item.fastMode && item.ultrafastMode);
}

export function validRuntimeReceipt(sessionId: string, change: RuntimeCommand, value: TaskControlPeerRuntime): boolean {
  const { effective, pending, result, generation } = value;
  if (value.$unknown?.length || value.sessionId !== sessionId || generation === undefined || generation > safe
    || value.modelGroupId !== undefined && !id(value.modelGroupId)
    || value.detached !== undefined && (change.case !== "setRuntime" || change.value.groupAction.case !== "detachModelGroup")
    || effective && !validProfile(effective) || pending && (!validProfile(pending) || value.pendingGeneration !== generation
      || value.pendingSource !== "agent" && value.pendingSource !== "fallback")
    || !pending && (value.pendingGeneration !== undefined || value.pendingSource !== undefined)) return false;
  if (change.case === "readRuntime") {
    if (result.case !== "state") return false;
    const state = result.value;
    return !state.$unknown?.length && (!state.baseline || validProfile(state.baseline))
      && (!state.executionPaused || state.queuePaused)
      && (!state.queueBlock || validQueueBlock(state.queueBlock))
      && ["user", "system", "schedule"].includes(state.source) && state.turnGeneration > 0n && state.turnGeneration <= safe
      && (state.attention === undefined || ["awaiting", "done", "error"].includes(state.attention))
      && (state.startedAtMs === undefined || stamp(state.startedAtMs)) && stamp(state.lastActivityAtMs)
      && (state.handoffState === undefined || ["pending", "closed", "effect", "ready", "unknown"].includes(state.handoffState))
      && (state.activeState === undefined
        ? state.gracefulStopState === "idle" && ["idle", "completed", "failed", "queued", "archived"].includes(state.phase)
        : ["available", "unsupported", "waiting-for-safe-point", "requesting", "requested", "unconfirmed"].includes(state.gracefulStopState)
          && ["running", "waiting", "retrying", "dispatch_unknown"].includes(state.activeState)
          && state.phase === (state.activeState === "waiting" ? "needs-interaction" : "running"));
  }
  if (result.case !== "effectiveBoundary" || !["immediate", "next_turn", "next_send"].includes(result.value)
    || change.value.expectedGeneration === undefined) return false;
  if (change.value.groupAction.case === "detachModelGroup") return value.detached !== undefined && !value.modelGroupId
    && result.value === "immediate" && generation === change.value.expectedGeneration;
  if (generation <= change.value.expectedGeneration) return false;
  const applied = result.value === "immediate" ? effective : pending;
  if (!applied) return false;
  const patch = runtimePatch(change.value), current = applied.selection!;
  return (patch.backendId === undefined || patch.backendId === applied.backendId)
    && applied.providerDeviceId === "local"
    && (patch.modelGroup === undefined || patch.modelGroup === value.modelGroupId)
    && (patch.providerId == null || patch.providerId === current.model!.providerId)
    && (patch.modelId === undefined || patch.modelId === current.model!.modelId)
    && (patch.effort === undefined || patch.effort === current.effortId)
    && (patch.fastMode === undefined || patch.fastMode === decodeModelSpeed(current));
}

function modelPayload(value?: TaskControlPeerRuntimeProfile) {
  const selection = value?.selection;
  if (!selection?.model) return null;
  return { harness: value!.backendId, provider_device_id: value!.providerDeviceId, model: selection.model.modelId, provider_id: selection.model.providerId,
    effort: selection.effortId || null, fast: decodeModelSpeed(selection) };
}

export function runtimePayload(sessionId: string, value: TaskControlPeerRuntime) {
  const common = { session_id: sessionId, generation: Number(value.generation), model_group: value.modelGroupId ?? null,
    ...(value.detached !== undefined && { detached: value.detached }), effective: modelPayload(value.effective),
    pending: value.pending ? { generation: Number(value.pendingGeneration), source: value.pendingSource, profile: modelPayload(value.pending) } : null };
  if (value.result.case === "effectiveBoundary") return { ...common, status: value.result.value === "immediate" ? "applied" : "deferred",
    effective_boundary: value.result.value };
  if (value.result.case !== "state") throw new Error("Missing runtime state.");
  const state = value.result.value;
  return { ...common, phase: state.phase, active: state.activeState !== undefined,
    execution_paused: state.executionPaused, queue_paused: state.queuePaused, ...(state.queueBlock && { queue_block: queueBlockPayload(state.queueBlock) }),
    record_status: state.phase === "archived" || state.phase === "deleted" ? state.phase : "active",
    source: state.source, attention: state.attention ?? null, workflow: "task", turn_generation: Number(state.turnGeneration),
    started_at: state.startedAtMs === undefined ? null : new Date(Number(state.startedAtMs)).toISOString(),
    last_activity_at: new Date(Number(state.lastActivityAtMs)).toISOString(),
    current_action_summary: state.activeState ?? null, graceful_stop_state: state.gracefulStopState,
    baseline: modelPayload(state.baseline), handoff_state: state.handoffState ?? null, fallback_enabled: state.fallbackEnabled };
}
