import { EntityKind, OperationMutationSchema, OperationState, SessionState, StateImpact, type Operation, type OperationMutation } from "@joko/contracts";
import { sameSparseProfile } from "@joko/contracts";
import { toBinary } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import type { LocalState } from "./local-state.js";
import { resolveTaskWorktreeName, matchesWorktreeName, validWorktreeName } from "./worktree-naming.js";
import type { AppSnapshot, ConnectionProfile, NewSessionDraft, NewSessionLocalDraft, OperationApi, ProvisionalTaskReceipt, TargetView } from "./model.js";
import type { PairedNewDraftClear } from "./paired-draft-outbox.js";
import { ProvisionalDraftTask, type PreparationApi } from "./provisional-draft-task.js";
import type { PendingTaskInput } from "./task-input-admission.js";
import { sha256HexSync } from "./web-crypto.js";

export interface QueuedTaskCreation {
  readonly operationId: string;
  readonly firstInputOperationId: string;
  readonly draft: NewSessionDraft;
  readonly backendId: string;
  readonly targetKey: string;
  readonly enqueuedAt: number;
  readonly revision: number;
  readonly dialogueTargetOperationId?: string;
  readonly linkedWorktree?: { readonly worktreeKey: string; readonly branch: string };
  /** Only the first window to commit "started" may send a naming request.
   * A lost result falls back to the regular branch without a second inference. */
  readonly worktreeNaming?: { readonly phase: "requested" }
    | { readonly phase: "started"; readonly at: number }
    | { readonly phase: "done"; readonly name?: string };
  readonly destinationStarted?: boolean;
  readonly destination?: QueuedTaskDestination;
  readonly preparation?: ProvisionalTaskReceipt;
  readonly pairedNewDraftClear?: PairedNewDraftClear;
  readonly mutation?: OperationMutation;
  readonly cancelRequested?: boolean;
  readonly failure?: "rejected" | "projectChanged" | "bindingChanged" | "cancelled";
}

export interface QueuedTaskDestination {
  readonly id: string;
  readonly revision: bigint;
  readonly key: string;
}

export interface QueuedTaskCreationView {
  readonly operationId: string;
  readonly preview: string;
  readonly state: "queued" | "creating" | "cancelling" | NonNullable<QueuedTaskCreation["failure"]>;
  readonly canCancel: boolean;
}

export interface QueuedTaskCreationPresentation {
  readonly signal: AbortSignal;
  staged(): void;
  created(sessionId: string): void | Promise<void>;
  accepted(sessionId: string): void;
}

export type TaskCreationObservation =
  | { readonly state: "missing" | "unconfirmed" | "rejected" | "bindingChanged" }
  | { readonly state: "created"; readonly sessionId: string; readonly backendId: string; readonly generation: bigint };

export function offlineCreationTargetKey(snapshot: AppSnapshot, id: string): string | undefined {
  const target = snapshot.targets.find(item => item.id === id && !item.archived && item.trusted);
  return target && creationTargetKey(snapshot, target);
}

export function offlineDialogueBackendKey(snapshot: AppSnapshot, backendId: string): string | undefined {
  const backend = snapshot.backends.find(item => item.id === backendId);
  if (backend?.capabilities.get("input.text")?.supported === true) return JSON.stringify([backend.id, backend.instanceGeneration]);
}

function creationTargetKey(snapshot: AppSnapshot, target: TargetView): string | undefined {
  const backend = snapshot.backends.find(item => item.id === target.backendId);
  if (backend?.capabilities.get("input.text")?.supported === true && target.revision > 0n && target.workspaceId) {
    return JSON.stringify([target.id, target.revision.toString(), target.workspaceId, target.backendId, backend.instanceGeneration]);
  }
}

export function offlineDialogueDestination(snapshot: AppSnapshot, id: string, backendId: string): QueuedTaskDestination | undefined {
  const target = snapshot.targets.find(item => item.id === id && !item.archived && !item.trusted && !item.remoteWorkspace && item.backendId === backendId);
  const workspace = target && snapshot.workspaces.find(item => item.id === target.workspaceId && item.targetId === id);
  if (!target || workspace?.kind !== "managedDialogue" || workspace.trusted || workspace.remoteWorkspace) return;
  const key = creationTargetKey(snapshot, target);
  if (key) return { id, revision: target.revision, key };
}

export function queuedCreationDraft(row: QueuedTaskCreation): NewSessionDraft | undefined {
  if (!row.dialogueTargetOperationId && !row.linkedWorktree) {
    const naming = row.worktreeNaming;
    if (row.draft.worktree && naming?.phase === "done" && validWorktreeName(naming.name)) {
      return { ...row.draft, worktree: { ...row.draft.worktree, name: naming.name } };
    }
    return row.draft;
  }
  return row.destination ? { ...row.draft, targetId: row.destination.id, expectedTargetRevision: row.destination.revision } : undefined;
}

export function canCancelQueuedTaskCreation(row: QueuedTaskCreation): boolean {
  const payload = row.mutation?.payload;
  return !row.failure && !row.cancelRequested && !(row.destinationStarted && !row.destination) && (!row.mutation || payload?.case === "createSession"
    && !payload.value.provisionalDraftId && !payload.value.reuseProvisionalSessionId
    && row.draft.initialPlacement !== "dialogue");
}

export function queuedTaskCreationView(row: QueuedTaskCreation, form: NewSessionLocalDraft): QueuedTaskCreationView {
  return {
    operationId: row.operationId,
    preview: form.text.replace(/\s+/gu, " ").trim().slice(0, 120) || form.attachments[0]?.file.name || row.draft.name,
    state: row.failure ?? (row.cancelRequested ? "cancelling" : row.mutation || row.destinationStarted || row.worktreeNaming?.phase === "started" ? "creating" : "queued"),
    canCancel: canCancelQueuedTaskCreation(row)
  };
}

export function queuedTaskCreationReceipt(row: QueuedTaskCreation, connectionId: string, operation?: Operation): TaskCreationObservation {
  const mutation = operation?.mutation, payload = mutation?.payload;
  const draft = queuedCreationDraft(row);
  if (!operation || operation.operationId !== row.operationId || operation.connectionId !== connectionId || !row.mutation
    || !draft || !mutation || payload?.case !== "createSession" || payload.value.targetId !== draft.targetId || payload.value.backendId !== row.backendId
    || !mutation.preconditions.some(item => item.entity?.kind === EntityKind.TARGET && item.entity.id === draft.targetId
      && item.expectedRevision?.value === draft.expectedTargetRevision)
    || sha256HexSync(toBinary(OperationMutationSchema, mutation)) !== sha256HexSync(toBinary(OperationMutationSchema, row.mutation))) return { state: "unconfirmed" };
  if (operation.state === OperationState.SUCCEEDED) {
    const result = operation.result?.payload;
    if (result?.case === "session" && result.value.sessionId && !result.value.provisionalDraftId) {
      const session = result.value, observed = session.nativeBinding?.runtimeGeneration, request = payload.value;
      const generation = operation.result?.createdTaskRuntimeGeneration ?? (observed === 1n ? observed : undefined);
      const model = request.taskModelGroup ? undefined : request.model?.model;
      const backendMatches = session.backendId === row.backendId || !!request.taskModelGroup && !!session.backendId
        && session.nativeBinding?.backendId === session.backendId;
      if (!generation || generation < 1n || generation > BigInt(Number.MAX_SAFE_INTEGER) || generation !== observed || !backendMatches
        || session.targetId !== draft.targetId || request.reuseProvisionalSessionId && session.sessionId !== request.reuseProvisionalSessionId
        || draft.worktree?.name !== request.worktreeName || !matchesWorktreeName(request.worktreeName, session.worktree?.branch)
        || (draft.worktree?.onDemand === true) !== (request.worktreeOnDemand === true)
        || (request.worktreeOnDemand === true) !== (session.worktree?.checkoutPending === true)
        || !sameSparseProfile(draft.worktree?.sparseProfile, request.worktreeSparseProfile)
        || request.worktreeSparseProfile && !sameSparseProfile(request.worktreeSparseProfile, session.worktree?.sparseProfile)
        || session.archived || session.state === SessionState.CLOSED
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

interface QueuedTaskCreationAccess extends Pick<OperationApi, "suggestWorktreeName"> {
  worktreeNamingEnabled?(): Promise<boolean>;
  readonly preparationApi: PreparationApi;
  current(): boolean;
  targetCurrent(row: QueuedTaskCreation): boolean;
  firstInputKey(row: QueuedTaskCreation, binding: Extract<TaskCreationObservation, { state: "created" }>): string | undefined;
  prepare(draft: NewSessionDraft, signal: AbortSignal): Promise<OperationMutation>;
  resolveDialogue?(row: QueuedTaskCreation, signal: AbortSignal): Promise<QueuedTaskDestination | undefined>;
  resolveLinkedWorktree?(row: QueuedTaskCreation, signal: AbortSignal): Promise<QueuedTaskDestination | undefined>;
  read(row: QueuedTaskCreation, signal: AbortSignal): Promise<TaskCreationObservation>;
  submit(row: QueuedTaskCreation, signal: AbortSignal): Promise<TaskCreationObservation>;
  cancel(row: QueuedTaskCreation, signal: AbortSignal): Promise<TaskCreationObservation>;
  settled?(row: QueuedTaskCreation, sessionId?: string): void;
}

export async function replayQueuedTaskCreations(local: Pick<LocalState, "listQueuedTaskCreations" | "updateQueuedTaskCreation" | "finishQueuedTaskCreation">,
  profile: ConnectionProfile, signal: AbortSignal, access: QueuedTaskCreationAccess): Promise<boolean> {
  let retry = false;
  for (const { record, form } of await local.listQueuedTaskCreations(profile)) {
    if (signal.aborted || !access.current()) break;
    if (record.failure) { access.settled?.(record); continue; }
    let row = record;
    const assertCurrent = () => { if (signal.aborted || !access.current()) throw new Error("The original task creation connection changed."); };
    const update = async (patch: Partial<Pick<QueuedTaskCreation, "preparation" | "mutation" | "failure" | "destination" | "destinationStarted" | "worktreeNaming">>) => {
      assertCurrent();
      const saved = await local.updateQueuedTaskCreation(profile, row, patch);
      if (!saved) throw new Error("The queued task changed in another window.");
      row = saved;
      if (row.failure) access.settled?.(row);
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
        if ((row.dialogueTargetOperationId && !row.destination) || row.linkedWorktree) {
          const resolve = row.linkedWorktree ? access.resolveLinkedWorktree : access.resolveDialogue;
          if (!resolve) { retry = true; continue; }
          if (!row.destinationStarted) await update({ destinationStarted: true });
          const destination = await resolve(row, signal);
          if (!destination) { retry = true; continue; }
          if (!row.destination) await update({ destination });
          else if (row.destination.key !== destination.key) {
            if (row.mutation) retry = true;
            else await update({ failure: "projectChanged" });
            continue;
          }
        }
        if (!row.mutation) {
          const naming = row.worktreeNaming;
          if (naming && naming.phase !== "done") {
            if (naming.phase === "started" && Date.now() >= naming.at && Date.now() - naming.at < 10_000) {
              retry = true;
              continue;
            }
            const { draft } = row;
            let name: string | undefined;
            if (naming.phase === "requested" && draft.worktree && draft.expectedTargetRevision
              && !row.dialogueTargetOperationId && !row.linkedWorktree && !row.preparation?.adoptOperationId
              && access.suggestWorktreeName && await access.worktreeNamingEnabled?.()) {
              await update({ worktreeNaming: { phase: "started", at: Date.now() } });
              if (!access.targetCurrent(row)) { await update({ failure: "projectChanged" }); continue; }
              name = await resolveTaskWorktreeName(access, draft.targetId, draft.expectedTargetRevision, form.text, signal);
              assertCurrent();
              if (name && !await access.worktreeNamingEnabled?.()) name = undefined;
            }
            await update({ worktreeNaming: { phase: "done", ...(name && { name }) } });
          }
          const submissionDraft = queuedCreationDraft(row);
          if (!submissionDraft || !access.targetCurrent(row)) { await update({ failure: "projectChanged" }); continue; }
          const preparation = new ProvisionalDraftTask({ api: access.preparationApi, read: () => row.preparation,
            save: value => update({ preparation: value }), isCurrent: () => !signal.aborted && access.current() && access.targetCurrent(row) });
          if (submissionDraft.taskModelGroup && !await preparation.retire()) { retry = true; continue; }
          const prepared = submissionDraft.taskModelGroup ? {} : await preparation.take(submissionDraft, row.operationId);
          const mutation = await access.prepare({ ...submissionDraft, ...prepared }, signal);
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
        if (await local.finishQueuedTaskCreation(profile, row, input)) access.settled?.(row, outcome.sessionId);
        else retry = true;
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
