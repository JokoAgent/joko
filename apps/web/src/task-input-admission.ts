import { EntityKind, OperationState, StateImpact, type Operation } from "@joko/contracts";
import type { ComposerDraft, ConnectionProfile, OperationApi } from "./model.js";
import type { SessionDraftSurface } from "./local-state.js";
import { randomUuid } from "./web-crypto.js";

export interface PendingTaskInput {
  readonly operationId: string;
  readonly sessionId: string;
  readonly generation: bigint;
  readonly mutationDigest?: string;
}

export type TaskInputOutcome = "unconfirmed" | "accepted" | "rejected";
export const inputAdmissionUnknown = "INPUT_ADMISSION_UNKNOWN";
export const inputAdmissionPending = "TASK_INPUT_RECOVERY_PENDING";
export function pendingInputError(error: unknown): boolean {
  return error !== null && typeof error === "object" && "code" in error && error.code === inputAdmissionPending;
}

export interface TaskInputSubmission {
  readonly operationId: string;
  readonly beforeDispatch: (mutationDigest: string) => Promise<void>;
}

export function validTaskInput(value: unknown): PendingTaskInput {
  const record = value as Partial<PendingTaskInput> | undefined;
  if (!record || typeof record.sessionId !== "string" || !record.sessionId || record.sessionId.trim() !== record.sessionId || record.sessionId.length > 512
    || /[\u0000-\u001f\u007f]/u.test(record.sessionId) || typeof record.operationId !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(record.operationId)
    || typeof record.generation !== "bigint" || record.generation < 1n || record.generation > BigInt(Number.MAX_SAFE_INTEGER)
    || record.mutationDigest !== undefined && !/^[0-9a-f]{64}$/u.test(record.mutationDigest)
    || Object.keys(record).some(key => !["operationId", "sessionId", "generation", "mutationDigest"].includes(key))) throw new Error("The original input receipt is invalid.");
  return record as PendingTaskInput;
}

export function taskInputOutcome(operation: Operation | undefined, profile: ConnectionProfile, record: PendingTaskInput, observedDigest?: string): TaskInputOutcome {
  const input = operation?.mutation?.payload;
  if (!operation || operation.operationId !== record.operationId || operation.connectionId !== profile.id || !record.mutationDigest || observedDigest !== record.mutationDigest
    || input?.case !== "sendInput" || input.value.sessionId !== record.sessionId || input.value.messageEdit || input.value.partnerStarterEventId
    || !operation.mutation?.preconditions.some(item => item.entity?.kind === EntityKind.SESSION && item.entity.id === record.sessionId && item.expectedGeneration === record.generation)) return "unconfirmed";
  if (operation.state === OperationState.SUCCEEDED) {
    const queued = operation.result?.payload;
    return queued?.case === "queueItem" && queued.value.queueItemId && queued.value.sessionId === record.sessionId && queued.value.sourceId === record.operationId
      ? "accepted" : "unconfirmed";
  }
  if ([OperationState.FAILED, OperationState.CANCELLED, OperationState.CONFLICT].includes(operation.state) && operation.error
    && [operation.error.nativeSessionImpact, operation.error.queueImpact, operation.error.workspaceImpact].every(impact => impact === StateImpact.UNCHANGED)) return "rejected";
  return "unconfirmed";
}

export type TaskInputRecovery = { readonly input: ComposerDraft; readonly draft: ComposerDraft; readonly revision: number };
export interface TaskInputStorage {
  listTaskInputs(profile: ConnectionProfile, id: string, surface: SessionDraftSurface): Promise<readonly PendingTaskInput[]>;
  readTaskInput(profile: ConnectionProfile, id: string, surface: SessionDraftSurface, operationId: string): Promise<PendingTaskInput | undefined>;
  stageTaskInput(profile: ConnectionProfile, surface: SessionDraftSurface, record: PendingTaskInput, draft: ComposerDraft, consumesComposer?: boolean): Promise<boolean>;
  markTaskInputIssued(profile: ConnectionProfile, surface: SessionDraftSurface, record: PendingTaskInput, digest: string): Promise<void>;
  finishTaskInput(profile: ConnectionProfile, surface: SessionDraftSurface, record: PendingTaskInput, restore: boolean): Promise<TaskInputRecovery | undefined>;
}

export interface TaskInputRecoveryApi {
  prepare(id: string, draft: ComposerDraft, admission: Parameters<OperationApi["send"]>[2], consumesComposer?: boolean): Promise<{ dispatch(): Promise<void>; cancel(): Promise<void> }>;
  list(sessionId: string): Promise<readonly PendingTaskInput[]>;
  check(original: PendingTaskInput, signal?: AbortSignal, restorePreparation?: boolean): Promise<TaskInputOutcome>;
  subscribe(listener: (sessionId: string) => void): () => void;
}

export function bindTaskInputRecovery(profile: ConnectionProfile, local: TaskInputStorage, access: {
  surface(id: string): Promise<SessionDraftSurface>;
  current(): void;
  read(record: PendingTaskInput, signal?: AbortSignal): Promise<TaskInputOutcome>;
  send(id: string, draft: ComposerDraft, admission: Parameters<OperationApi["send"]>[2] & { readonly original: TaskInputSubmission }): Promise<void>;
  restored(id: string, result: TaskInputRecovery): void;
}): TaskInputRecoveryApi & Pick<OperationApi, "send"> {
  const listeners = new Set<(id: string) => void>(), preparing = new Set<string>();
  const changed = (id: string) => { for (const listener of listeners) listener(id); };
  const pending = (cause?: unknown) => Object.assign(new Error("Check the original input delivery before sending it again.", { cause }), { code: inputAdmissionPending });
  const prepare: TaskInputRecoveryApi["prepare"] = async (id, draft, admission, consumesComposer) => {
    access.current();
    const surface = await access.surface(id);
    let record: PendingTaskInput = { sessionId: id, operationId: randomUuid(), generation: admission.expectedGeneration };
    access.current();
    if (!await local.stageTaskInput(profile, surface, record, draft, consumesComposer)) throw new Error("The original task input is no longer available for submission.");
    preparing.add(record.operationId);
    let started = false;
    return {
      async cancel() {
        if (started) return;
        started = true; preparing.delete(record.operationId);
        await local.finishTaskInput(profile, surface, record, false); changed(id);
      },
      async dispatch() {
        if (started) throw new Error("The original input preparation is no longer available.");
        started = true;
        let accepted = false;
        try {
          access.current();
          await access.send(id, draft, { ...admission, original: { operationId: record.operationId, beforeDispatch: async digest => {
            access.current(); await local.markTaskInputIssued(profile, surface, record, digest);
            record = { ...record, mutationDigest: digest }; access.current();
          } } });
          accepted = true;
          await local.finishTaskInput(profile, surface, record, false);
        } catch (error) {
          if (accepted || record.mutationDigest && error && typeof error === "object" && "code" in error && error.code === inputAdmissionUnknown) throw pending(error);
          await local.finishTaskInput(profile, surface, record, false);
          throw error;
        } finally { preparing.delete(record.operationId); changed(id); }
      }
    };
  };
  return {
    prepare,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async list(id) { return local.listTaskInputs(profile, id, await access.surface(id)); },
    async check(original, signal, restorePreparation = false) {
      access.current(); const surface = await access.surface(original.sessionId);
      const saved = await local.readTaskInput(profile, original.sessionId, surface, original.operationId);
      if (saved?.operationId !== original.operationId || saved.generation !== original.generation || saved.mutationDigest !== original.mutationDigest) return "unconfirmed";
      signal?.throwIfAborted(); access.current();
      const outcome = saved.mutationDigest ? await access.read(saved, signal)
        : restorePreparation && !preparing.has(saved.operationId) ? "rejected" : "unconfirmed";
      signal?.throwIfAborted(); access.current();
      if (outcome !== "unconfirmed") {
        const restored = await local.finishTaskInput(profile, surface, saved, outcome === "rejected");
        if (restored) access.restored(saved.sessionId, restored);
        changed(saved.sessionId);
      }
      return outcome;
    },
    async send(...args) { await (await prepare(...args)).dispatch(); }
  };
}
