import { EntityKind, OperationState, StateImpact, type Operation } from "@joko/contracts";
import { Code, ConnectError } from "@connectrpc/connect";
import type { ComposerDraft, ConnectionProfile, OperationApi, SessionView } from "./model.js";
import type { SessionDraftSurface } from "./local-state.js";
import { randomUuid } from "./web-crypto.js";

export interface PendingTaskInput {
  readonly operationId: string;
  readonly sessionId: string;
  readonly generation: bigint;
  readonly mutationDigest?: string;
  readonly offline?: {
    /** Persist the wire format with the first dispatch, including across reloads. */
    readonly requireOrdinaryTask?: true;
    readonly surface: SessionDraftSurface;
    readonly sessionKey: string;
    readonly enqueuedAt: number;
    readonly preview: string;
  };
}

export function offlineTaskInputSessionKey(session: SessionView): string {
  return JSON.stringify([session.id, session.generation.toString(), session.backendId, session.targetId,
    session.model, session.permissionMode, session.planMode]);
}

export type TaskInputOutcome = "unconfirmed" | "accepted" | "rejected";
export type TaskInputObservation = TaskInputOutcome | "missing";
export const inputAdmissionUnknown = "INPUT_ADMISSION_UNKNOWN";
export const inputAdmissionPending = "TASK_INPUT_RECOVERY_PENDING";
export function pendingInputError(error: unknown): boolean {
  return error !== null && typeof error === "object" && "code" in error && error.code === inputAdmissionPending;
}

export interface TaskInputSubmission {
  readonly operationId: string;
  readonly requireOrdinaryTask?: true;
  readonly beforeDispatch: (mutationDigest: string) => Promise<void>;
}

export function validTaskInput(value: unknown): PendingTaskInput {
  const record = value as Partial<PendingTaskInput> | undefined;
  if (!record || typeof record.sessionId !== "string" || !record.sessionId || record.sessionId.trim() !== record.sessionId || record.sessionId.length > 512
    || /[\u0000-\u001f\u007f]/u.test(record.sessionId) || typeof record.operationId !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(record.operationId)
    || typeof record.generation !== "bigint" || record.generation < 1n || record.generation > BigInt(Number.MAX_SAFE_INTEGER)
    || record.mutationDigest !== undefined && !/^[0-9a-f]{64}$/u.test(record.mutationDigest)
    || Object.keys(record).some(key => !["operationId", "sessionId", "generation", "mutationDigest", "offline"].includes(key))) throw new Error("The original input receipt is invalid.");
  if (record.offline !== undefined && (!record.offline || typeof record.offline.surface !== "string"
    || record.offline.requireOrdinaryTask !== undefined && record.offline.requireOrdinaryTask !== true
    || typeof record.offline.sessionKey !== "string" || record.offline.sessionKey.length > 4096
    || typeof record.offline.preview !== "string" || record.offline.preview.length > 120
    || !Number.isSafeInteger(record.offline.enqueuedAt) || record.offline.enqueuedAt < 0)) throw new Error("The offline task input is invalid.");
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
  finishTaskInput(profile: ConnectionProfile, surface: SessionDraftSurface, record: PendingTaskInput, restore: boolean, accepted?: boolean): Promise<TaskInputRecovery | undefined>;
}

export interface OfflineTaskInputStorage extends TaskInputStorage {
  readonly offlineTaskInputChanges: EventTarget;
  queueTaskInput(profile: ConnectionProfile, record: PendingTaskInput, draft: ComposerDraft, expectedRevision: number): Promise<number>;
  listOfflineTaskInputs(profile: ConnectionProfile): Promise<readonly { record: PendingTaskInput; draft: ComposerDraft }[]>;
}

export interface TaskInputRecoveryApi {
  prepare(id: string, draft: ComposerDraft, admission: Parameters<OperationApi["send"]>[2], consumesComposer?: boolean): Promise<{ dispatch(): Promise<void>; cancel(): Promise<void> }>;
  list(sessionId: string): Promise<readonly PendingTaskInput[]>;
  check(original: PendingTaskInput, signal?: AbortSignal, restorePreparation?: boolean): Promise<TaskInputOutcome>;
  subscribe(listener: (sessionId: string) => void): () => void;
  canQueue?(id: string, generation: bigint): boolean;
  queue?(id: string, draft: ComposerDraft, expectedGeneration: bigint, expectedRevision: number): Promise<number>;
  cancelQueued?(original: PendingTaskInput): Promise<void>;
  discardQueued?(original: PendingTaskInput): Promise<void>;
}

type TaskInputAccess = {
  surface(id: string): Promise<SessionDraftSurface>;
  current(): void;
  read(record: PendingTaskInput, signal?: AbortSignal): Promise<TaskInputObservation>;
  send(id: string, draft: ComposerDraft, admission: Parameters<OperationApi["send"]>[2] & { readonly original: TaskInputSubmission }): Promise<void>;
  restored(id: string, result: TaskInputRecovery): void;
};

export function bindTaskInputRecovery(profile: ConnectionProfile, local: TaskInputStorage, access: TaskInputAccess,
  offline?: { local: OfflineTaskInputStorage; sessionKey(id: string, generation: bigint): string | undefined; ownsDraft?(id: string): boolean }
): TaskInputRecoveryApi & Pick<OperationApi, "send"> {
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
    subscribe(listener) {
      listeners.add(listener);
      const queued = (event: Event) => listener((event as CustomEvent<string>).detail);
      offline?.local.offlineTaskInputChanges.addEventListener("change", queued);
      return () => { listeners.delete(listener); offline?.local.offlineTaskInputChanges.removeEventListener("change", queued); };
    },
    async list(id) { return local.listTaskInputs(profile, id, await access.surface(id)); },
    async check(original, signal, restorePreparation = false) {
      access.current(); const surface = await access.surface(original.sessionId);
      const saved = await local.readTaskInput(profile, original.sessionId, surface, original.operationId);
      if (saved?.operationId !== original.operationId || saved.generation !== original.generation || saved.mutationDigest !== original.mutationDigest) return "unconfirmed";
      signal?.throwIfAborted(); access.current();
      const observed = saved.mutationDigest ? await access.read(saved, signal)
        : restorePreparation && !saved.offline && !preparing.has(saved.operationId) ? "rejected" : "unconfirmed";
      signal?.throwIfAborted(); access.current();
      const outcome = observed === "missing" ? "unconfirmed" : observed;
      if (outcome === "rejected" && saved.offline && offline?.ownsDraft?.(saved.sessionId) === false) return "unconfirmed";
      if (outcome !== "unconfirmed") {
        const restored = await local.finishTaskInput(profile, surface, saved, outcome === "rejected", outcome === "accepted");
        if (restored) access.restored(saved.sessionId, restored);
        changed(saved.sessionId);
      }
      return outcome;
    },
    async send(...args) { await (await prepare(...args)).dispatch(); },
    ...(offline ? {
      canQueue: (id, generation) => offline.sessionKey(id, generation) !== undefined,
      queue: async (id, draft, generation, expectedRevision) => {
        const key = offline.sessionKey(id, generation), surface = await access.surface(id);
        if (!key || offline.sessionKey(id, generation) !== key || draft.deliveryMode === "steer" || draft.replyQuote || draft.todoQuote) {
          throw new Error("The original offline task is unavailable for queued input.");
        }
        return offline.local.queueTaskInput(profile, { operationId: randomUuid(), sessionId: id, generation,
          offline: { surface, sessionKey: key, enqueuedAt: Date.now(), preview: draft.text.replace(/\s+/gu, " ").trim().slice(0, 120) } },
        draft, expectedRevision);
      },
      cancelQueued: async original => {
        const surface = await access.surface(original.sessionId);
        if (!original.offline || original.offline.surface !== surface || original.mutationDigest || offline.ownsDraft?.(original.sessionId) === false) return;
        const restored = await local.finishTaskInput(profile, surface, original, true);
        if (restored) access.restored(original.sessionId, restored);
      },
      discardQueued: async original => {
        const surface = await access.surface(original.sessionId);
        if (!original.offline || original.offline.surface !== surface || original.mutationDigest) return;
        await local.finishTaskInput(profile, surface, original, false);
      }
    } satisfies Pick<TaskInputRecoveryApi, "canQueue" | "queue" | "cancelQueued" | "discardQueued"> : {})
  };
}

export async function replayOfflineTaskInputs(
  local: OfflineTaskInputStorage, profile: ConnectionProfile, signal: AbortSignal,
  access: Pick<TaskInputAccess, "read" | "send" | "restored"> & {
    current(record: PendingTaskInput): boolean;
    settled?(record: PendingTaskInput, accepted: boolean): void;
  }
): Promise<boolean> {
  let retry = false;
  const blocked = new Set<string>();
  for (const { record, draft } of await local.listOfflineTaskInputs(profile)) {
    if (signal.aborted) break;
    const surface = record.offline!.surface;
    if (blocked.has(record.sessionId) || !access.current(record)) continue;
    let issued = record.mutationDigest === undefined ? undefined : record;
    const finish = async (input: PendingTaskInput, restore: boolean) => {
      const restored = await local.finishTaskInput(profile, surface, input, restore, !restore);
      if (restored) access.restored(record.sessionId, restored);
      access.settled?.(input, !restore);
    };
    try {
      if (issued) {
        const outcome = await access.read(issued, signal);
        if (signal.aborted || !access.current(record)) continue;
        if (outcome === "unconfirmed") { blocked.add(record.sessionId); retry = true; continue; }
        if (outcome !== "missing") { await finish(issued, outcome === "rejected"); continue; }
      }
      // Older attempts must keep the original body hash. A never-issued input
      // can acquire the stronger admission guard on its first submission.
      const candidate = issued ?? { ...record, offline: { ...record.offline!, requireOrdinaryTask: true as const } };
      await access.send(record.sessionId, draft, { expectedGeneration: record.generation, original: {
        operationId: record.operationId, requireOrdinaryTask: candidate.offline!.requireOrdinaryTask,
        beforeDispatch: async digest => {
          signal.throwIfAborted();
          if (!access.current(record)) throw new Error("The original queued input changed.");
          await local.markTaskInputIssued(profile, surface, issued ?? candidate, digest);
          issued ??= { ...candidate, mutationDigest: digest };
          signal.throwIfAborted();
          if (!access.current(record)) throw new Error("The original queued input changed.");
        }
      } });
      if (issued) await finish(issued, false);
    } catch (error) {
      blocked.add(record.sessionId);
      if (signal.aborted || !access.current(record)) continue;
      if (issued) {
        const outcome = await access.read(issued, signal).catch(() => "unconfirmed" as const);
        if (!signal.aborted && access.current(record) && (outcome === "accepted" || outcome === "rejected")) await finish(issued, outcome === "rejected");
        else if (!signal.aborted) retry = true;
      } else if (error instanceof ConnectError && [Code.Unavailable, Code.DeadlineExceeded, Code.Canceled].includes(error.code)) retry = true;
      else if (!pendingInputError(error)) await finish(record, true);
    }
  }
  return retry;
}
