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
const safe = BigInt(Number.MAX_SAFE_INTEGER);
const stamp = (value: bigint) => value > 0n && value <= 8_640_000_000_000_000n;
const id = (value: string) => value.length > 0 && value.length <= 256 && value.trim() === value && !/[\0-\x1f\x7f]/u.test(value);

export function runtimeCommand(generation: number, patch: SessionRuntimePatch): RuntimeCommand {
  return { case: "setRuntime", value: create(TaskControlPeerRuntimePatchSchema, {
    expectedGeneration: BigInt(generation), backendId: patch.backendId, modelId: patch.modelId, effort: patch.effort,
    provider: patch.providerId === undefined ? undefined : patch.providerId === null
      ? { case: "defaultProvider", value: true } : { case: "providerId", value: patch.providerId },
    speed: patch.fastMode === undefined ? undefined : patch.fastMode === "ultrafast"
      ? { case: "ultrafast", value: true } : { case: "fastMode", value: patch.fastMode }
  }) };
}

export function validRuntimePatch(input: TaskControlPeerRuntimePatch): boolean {
  return !input.$unknown?.length && input.expectedGeneration !== undefined && input.expectedGeneration >= 0n && input.expectedGeneration < safe
    && (input.backendId !== undefined || input.provider.case !== undefined || input.modelId !== undefined
      || input.effort !== undefined || input.speed.case !== undefined)
    && (input.backendId === undefined || id(input.backendId) && !input.backendId.includes("::"))
    && (input.provider.case === undefined || (input.provider.case === "providerId" ? id(input.provider.value) : input.provider.value))
    && (input.modelId === undefined || id(input.modelId))
    && (input.effort === undefined || MODEL_REASONING_EFFORTS.some(level => level === input.effort))
    && (input.speed.case !== "ultrafast" || input.speed.value);
}

export function runtimePatch(input: TaskControlPeerRuntimePatch): SessionRuntimePatch {
  return {
    ...(input.backendId !== undefined && { backendId: input.backendId }),
    ...(input.provider.case && { providerId: input.provider.case === "providerId" ? input.provider.value : null }),
    ...(input.modelId !== undefined && { modelId: input.modelId }),
    ...(input.effort !== undefined && { effort: input.effort }),
    ...(input.speed.case && { fastMode: input.speed.case === "ultrafast" ? "ultrafast" : input.speed.value })
  };
}

function profile(value?: SessionRuntimeProfile) {
  return value && { backendId: value.backendId, selection: {
    model: { modelId: value.modelId, providerId: value.providerId }, effortId: value.effort ?? "", ...encodeModelSpeed(value.fastMode)
  } };
}

function selection(runtime: Omit<SessionRuntimeMutationResult, "status">) {
  return { generation: BigInt(runtime.generation), effective: profile(runtime.effective),
    ...(runtime.pending && { pending: profile(runtime.pending.profile), pendingGeneration: BigInt(runtime.pending.generation),
      pendingSource: runtime.pending.source }) };
}

export function readRuntime(store: OperationalStore, host: Pick<SessionHost, "getSessionRuntimeControl" | "sessionRuntimeFallbackEnabled">,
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
  return create(TaskControlPeerRuntimeSchema, { sessionId, ...selection(runtime), result: { case: "state", value: {
    baseline: profile(runtime.baseline), phase, source: latest?.source ?? "user", attention: task.attention?.kind,
    turnGeneration: BigInt(task.binding.generation), startedAtMs: latest?.startedAt === undefined ? undefined : BigInt(latest.startedAt),
    lastActivityAtMs: BigInt(last?.emittedAt ?? task.updatedAt), activeState: active?.state,
    gracefulStopState: !active ? "idle" : taskStopState(store, active.id, active.activeAttemptId, task.binding.generation)
      ?? (backend.capabilities.get("turn.graceful_stop")?.supported ? "available" : "unsupported"),
    handoffState: runtime.handoffState, fallbackEnabled: host.sessionRuntimeFallbackEnabled(),
    queuePaused: control.paused, executionPaused: control.executionPaused, queueBlock
  } } });
}

export function appliedRuntime(sessionId: string, result: SessionRuntimeMutationResult) {
  return create(TaskControlPeerRuntimeSchema, { sessionId, ...selection(result), result: { case: "effectiveBoundary",
    value: result.effectiveBoundary ?? (result.status === "deferred" ? "next_turn" : "immediate") } });
}

function validProfile(value: TaskControlPeerRuntimeProfile) {
  const item = value.selection, model = item?.model;
  return !value.$unknown?.length && id(value.backendId) && !!item && !item.$unknown?.length && !!model && !model.$unknown?.length
    && id(model.providerId) && id(model.modelId) && (!item.effortId || id(item.effortId)) && !(item.fastMode && item.ultrafastMode);
}

export function validRuntimeReceipt(sessionId: string, change: RuntimeCommand, value: TaskControlPeerRuntime): boolean {
  const { effective, pending, result, generation } = value;
  if (value.$unknown?.length || value.sessionId !== sessionId || generation === undefined || generation > safe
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
    || change.value.expectedGeneration === undefined || generation <= change.value.expectedGeneration) return false;
  const applied = result.value === "immediate" ? effective : pending;
  if (!applied) return false;
  const patch = runtimePatch(change.value), current = applied.selection!;
  return (patch.backendId === undefined || patch.backendId === applied.backendId)
    && (patch.providerId == null || patch.providerId === current.model!.providerId)
    && (patch.modelId === undefined || patch.modelId === current.model!.modelId)
    && (patch.effort === undefined || patch.effort === current.effortId)
    && (patch.fastMode === undefined || patch.fastMode === decodeModelSpeed(current));
}

function modelPayload(value?: TaskControlPeerRuntimeProfile) {
  const selection = value?.selection;
  if (!selection?.model) return null;
  return { harness: value!.backendId, model: selection.model.modelId, provider_id: selection.model.providerId,
    effort: selection.effortId || null, fast: decodeModelSpeed(selection) };
}

export function runtimePayload(sessionId: string, value: TaskControlPeerRuntime) {
  const common = { session_id: sessionId, generation: Number(value.generation), effective: modelPayload(value.effective),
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
