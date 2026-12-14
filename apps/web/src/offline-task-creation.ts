import { EntityKind, OperationMutationSchema, OperationState, SessionState, StateImpact, type Operation, type OperationMutation } from "@joko/contracts";
import { toBinary } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import type { LocalState } from "./local-state.js";
import type { AppSnapshot, ConnectionProfile, NewSessionDraft, NewSessionLocalDraft, ProvisionalTaskReceipt } from "./model.js";
import { ProvisionalDraftTask, type PreparationApi } from "./provisional-draft-task.js";
import type { PendingTaskInput } from "./task-input-admission.js";
import { sha256HexSync } from "./web-crypto.js";

export interface QueuedTaskCreation {
  readonly operationId: string;
  readonly firstInputOperationId: string;
  readonly draft: NewSessionDraft & { readonly expectedTargetRevision: bigint };
  readonly backendId: string;
  readonly targetKey: string;
  readonly enqueuedAt: number;
  readonly revision: number;
  readonly preparation?: ProvisionalTaskReceipt;
  readonly mutation?: OperationMutation;
  readonly cancelRequested?: boolean;
  readonly failure?: "rejected" | "projectChanged" | "bindingChanged" | "cancelled";
}

export interface QueuedTaskCreationView {
  readonly operationId: string;
  readonly preview: string;
  readonly state: "queued" | "creating" | "cancelling" | NonNullable<QueuedTaskCreation["failure"]>;
  readonly canCancel: boolean;
}

export type TaskCreationObservation =
  | { readonly state: "missing" | "unconfirmed" | "rejected" | "bindingChanged" }
  | { readonly state: "created"; readonly sessionId: string; readonly backendId: string; readonly generation: bigint };

export function offlineCreationTargetKey(snapshot: AppSnapshot, id: string): string | undefined {
  const target = snapshot.targets.find(item => item.id === id && !item.archived && item.trusted);
  const backend = target && snapshot.backends.find(item => item.id === target.backendId);
  if (!target || target.revision < 1n || !target.workspaceId || backend?.capabilities.get("input.text")?.supported !== true) return;
  return JSON.stringify([target.id, target.revision.toString(), target.workspaceId, target.backendId, backend.instanceGeneration]);
}

export function canCancelQueuedTaskCreation(row: QueuedTaskCreation): boolean {
  const payload = row.mutation?.payload;
  return !row.failure && !row.cancelRequested && (!row.mutation || payload?.case === "createSession"
    && !payload.value.provisionalDraftId && !payload.value.reuseProvisionalSessionId
    && row.draft.initialPlacement !== "dialogue");
}

export function queuedTaskCreationView(row: QueuedTaskCreation, form: NewSessionLocalDraft): QueuedTaskCreationView {
  return {
    operationId: row.operationId,
    preview: form.text.replace(/\s+/gu, " ").trim().slice(0, 120) || form.attachments[0]?.file.name || row.draft.name,
    state: row.failure ?? (row.cancelRequested ? "cancelling" : row.mutation ? "creating" : "queued"),
    canCancel: canCancelQueuedTaskCreation(row)
  };
}

export function queuedTaskCreationReceipt(row: QueuedTaskCreation, connectionId: string, operation?: Operation): TaskCreationObservation {
  const mutation = operation?.mutation, payload = mutation?.payload;
  if (!operation || operation.operationId !== row.operationId || operation.connectionId !== connectionId || !row.mutation
    || !mutation || payload?.case !== "createSession" || payload.value.targetId !== row.draft.targetId || payload.value.backendId !== row.backendId
    || !mutation.preconditions.some(item => item.entity?.kind === EntityKind.TARGET && item.entity.id === row.draft.targetId
      && item.expectedRevision?.value === row.draft.expectedTargetRevision)
    || sha256HexSync(toBinary(OperationMutationSchema, mutation)) !== sha256HexSync(toBinary(OperationMutationSchema, row.mutation))) return { state: "unconfirmed" };
  if (operation.state === OperationState.SUCCEEDED) {
    const result = operation.result?.payload;
    if (result?.case === "session" && result.value.sessionId && !result.value.provisionalDraftId) {
      const session = result.value, observed = session.nativeBinding?.runtimeGeneration, request = payload.value;
      const generation = operation.result?.createdTaskRuntimeGeneration ?? (observed === 1n && !request.reuseProvisionalSessionId ? observed : undefined);
      const model = request.taskModelGroup ? undefined : request.model?.model;
      const backendMatches = session.backendId === row.backendId || !!request.taskModelGroup && !!session.backendId
        && session.nativeBinding?.backendId === session.backendId;
      if (!generation || generation < 1n || generation > BigInt(Number.MAX_SAFE_INTEGER) || generation !== observed || !backendMatches
        || session.targetId !== row.draft.targetId || session.archived || session.state === SessionState.CLOSED
        || session.permissionMode !== request.permissionMode || session.planMode !== request.planMode
        || model && (session.model?.model?.providerId !== model.providerId || session.model?.model?.modelId !== model.modelId)) return { state: "bindingChanged" };
      return { state: "created", sessionId: session.sessionId, backendId: session.backendId, generation };
    }
  } else if ([OperationState.FAILED, OperationState.CANCELLED, OperationState.CONFLICT].includes(operation.state) && operation.error
    && [operation.error.nativeSessionImpact, operation.error.queueImpact, operation.error.workspaceImpact].every(impact => impact === StateImpact.UNCHANGED)) {
    return { state: "rejected" };
  }
  return { state: "unconfirmed" };
}

interface QueuedTaskCreationAccess {
  readonly preparationApi: PreparationApi;
  current(): boolean;
  targetCurrent(row: QueuedTaskCreation): boolean;
  firstInputKey(row: QueuedTaskCreation, binding: Extract<TaskCreationObservation, { state: "created" }>): string | undefined;
  prepare(draft: NewSessionDraft, signal: AbortSignal): Promise<OperationMutation>;
  read(row: QueuedTaskCreation, signal: AbortSignal): Promise<TaskCreationObservation>;
  submit(row: QueuedTaskCreation, signal: AbortSignal): Promise<TaskCreationObservation>;
  cancel(row: QueuedTaskCreation, signal: AbortSignal): Promise<TaskCreationObservation>;
}

export async function replayQueuedTaskCreations(local: Pick<LocalState, "listQueuedTaskCreations" | "updateQueuedTaskCreation" | "finishQueuedTaskCreation">,
  profile: ConnectionProfile, signal: AbortSignal, access: QueuedTaskCreationAccess): Promise<boolean> {
  let retry = false;
  for (const { record, form } of await local.listQueuedTaskCreations(profile)) {
    if (signal.aborted || !access.current()) break;
    if (record.failure) continue;
    let row = record;
    const assertCurrent = () => { if (signal.aborted || !access.current()) throw new Error("The original task creation connection changed."); };
    const update = async (patch: Partial<Pick<QueuedTaskCreation, "preparation" | "mutation" | "failure">>) => {
      assertCurrent();
      const saved = await local.updateQueuedTaskCreation(profile, row, patch);
      if (!saved) throw new Error("The queued task changed in another window.");
      row = saved;
      assertCurrent();
    };
    try {
      let outcome: TaskCreationObservation = { state: "missing" };
      if (row.mutation) outcome = await access.read(row, signal);
      assertCurrent();
      if (row.cancelRequested) {
        if (row.mutation && (outcome.state === "missing" || outcome.state === "unconfirmed")) outcome = await access.cancel(row, signal);
        if (!row.mutation || outcome.state === "rejected" || outcome.state === "created" || outcome.state === "bindingChanged") {
          await update({ failure: "cancelled", ...(outcome.state === "created" || outcome.state === "bindingChanged" ? { preparation: undefined } : {}) });
          continue;
        }
      } else if (outcome.state === "missing") {
        if (!access.targetCurrent(row)) {
          if (row.mutation) retry = true;
          else await update({ failure: "projectChanged" });
          continue;
        }
        if (!row.mutation) {
          const preparation = new ProvisionalDraftTask({ api: access.preparationApi, read: () => row.preparation,
            save: value => update({ preparation: value }), isCurrent: () => !signal.aborted && access.current() && access.targetCurrent(row) });
          if (row.draft.taskModelGroup && !await preparation.retire()) { retry = true; continue; }
          const prepared = row.draft.taskModelGroup ? {} : await preparation.take(row.draft, row.operationId);
          const mutation = await access.prepare({ ...row.draft, ...prepared }, signal);
          if (!access.targetCurrent(row)) throw new Error("The original project changed while preparing the queued task.");
          await update({ mutation });
        }
        outcome = await access.submit(row, signal);
      }
      assertCurrent();
      if (outcome.state === "rejected") await update({ failure: "rejected" });
      else if (outcome.state === "bindingChanged") await update({ failure: "bindingChanged", preparation: undefined });
      else if (outcome.state === "created") {
        const key = access.firstInputKey(row, outcome);
        if (!key) { retry = true; continue; }
        const input: PendingTaskInput = { sessionId: outcome.sessionId, generation: outcome.generation, operationId: row.firstInputOperationId,
          offline: { surface: "application", sessionKey: key, enqueuedAt: row.enqueuedAt, preview: queuedTaskCreationView(row, form).preview.slice(0, 120) } };
        if (!await local.finishQueuedTaskCreation(profile, row, input)) retry = true;
      } else retry = true;
    } catch (error) {
      if (signal.aborted || !access.current()) break;
      if (!row.mutation && error instanceof ConnectError && [Code.InvalidArgument, Code.FailedPrecondition, Code.PermissionDenied, Code.NotFound].includes(error.code)) {
        await update({ failure: "rejected" }).catch(() => undefined);
      }
      retry = true;
    }
  }
  return retry;
}
