import type { AppController } from "./controller.js";
import { pendingInputError } from "./task-input-admission.js";
import type {
  ComposerDraft,
  NewSessionDraft,
  NewSessionDraftSelection,
  ObjectiveLimitsView,
  ObjectiveView,
  TargetDraft,
  TargetView
} from "./model.js";
import { runtimeCommandOwnsApplicationCommand } from "./components/composer-palette.js";
import { requireStartedSkillLearningRun, type StartedSkillLearningRunView } from "./skill-learning-command.js";
import type { QueuedTaskCreationPresentation } from "./offline-task-creation.js";

type NewSessionFlowApi = Pick<AppController, "createSession" | "send" | "restoreFirstInputDraft">
  & Partial<Pick<AppController, "clearObjective" | "getObjective" | "listCommands" | "setObjective" | "startSkillLearning">>;
type ManagedDialogueFlowApi = Pick<AppController, "createTarget" | "createSession" | "send" | "refresh" | "restoreFirstInputDraft">
  & Partial<Pick<AppController, "clearObjective" | "getObjective" | "listCommands" | "setObjective" | "startSkillLearning">>;

export interface DelayedNewSessionDraft extends Omit<NewSessionDraft, "targetId"> {
  readonly selection: NewSessionDraftSelection;
  readonly importHistoryOnly?: true;
}

export interface RegionCaptureTaskAttachment {
  readonly id: string;
  readonly file: File;
  readonly action: "attach" | "ask" | "translate" | "explain" | "extract";
  readonly language: string;
}

/** The initiating draft activation; a later route with the same values is a new owner. */
export interface NewSessionSubmissionOwner {
  readonly team?: import("./new-task-team.js").NewTaskTeamDraft;
  readonly ownerDocument: Document;
  readonly signal: AbortSignal;
  readonly isCurrent: () => boolean;
  readonly contactsDialogueRequestId?: string;
  readonly preserveSourceDraft?: true;
  readonly queueFirstInput?: (presentation: Omit<QueuedTaskCreationPresentation, "staged">) => Promise<void>;
  /** Validate an authored command against the newly created runtime, before
   * the first input can be accepted. A pre-existing task is not required. */
  readonly beforeFirstInput?: (sessionId: string) => Promise<void>;
  /** A typed application-owned command candidate. Runtime ownership is still
   * refreshed after Session creation before this disposition is accepted. */
  readonly firstInputDisposition?: FirstInputDisposition;
  readonly onFirstInputAccepted?: (acceptance?: FirstInputAcceptance) => void;
}

export interface FirstInputLifecycle {
  readonly team?: {
    stage(sessionId: string, generation: bigint): Promise<void>;
    prepare(): Promise<void>;
    dispatch(): Promise<void>;
  };
  readonly beforeFirstInput?: (sessionId: string, generation: bigint) => Promise<void>;
  readonly disposition?: FirstInputDisposition;
  readonly signal?: AbortSignal;
  readonly prepareDialogueTarget?: (draft: TargetDraft) => Promise<Pick<TargetView, "id" | "revision">>;
  readonly onAccepted?: (acceptance: FirstInputAcceptance) => void;
}

/** The first action is sent to the new runtime or accepted by one typed
 * application owner. The full ComposerDraft remains the single recovery
 * payload for every path. */
export type FirstInputDisposition =
  | { readonly kind: "send" }
  | {
      readonly kind: "learn";
      readonly requestId: string;
      readonly backendId: string;
      readonly instruction: string;
      readonly evidence: "createdSession" | "freeText";
      readonly application: { readonly kind: "eligible" }
        | { readonly kind: "rejected"; readonly reason: "hub" | "structured" };
    }
  | {
      readonly kind: "objective";
      /** A typed slash command must yield to a loaded runtime command. */
      readonly source: "slash";
      readonly requestId: string;
      readonly action: "open" | "clear";
    }
  | {
      readonly kind: "objective";
      /** The explicit Add-menu dialog is an application action and never
       * delegates its submitted text to a same-named runtime command. */
      readonly source: "slash" | "dialog";
      readonly requestId: string;
      readonly action: "set";
      readonly text: string;
      readonly limits?: ObjectiveLimitsView;
    };

export type FirstInputAcceptance =
  | { readonly kind: "sent"; readonly sessionId: string }
  | {
      readonly kind: "learned";
      readonly sessionId: string;
      readonly run: StartedSkillLearningRunView;
    }
  | {
      readonly kind: "objectiveSet";
      readonly requestId: string;
      readonly sessionId: string;
      readonly sessionGeneration: bigint;
      readonly objective: ObjectiveView;
    }
  | {
      readonly kind: "objectiveDialog";
      readonly requestId: string;
      readonly sessionId: string;
      readonly sessionGeneration: bigint;
      /** The exact invocation installed into the created task. Saving the
       * dialog may consume it only while this full draft still matches. */
      readonly expectedDraft: ComposerDraft;
    }
  | {
      readonly kind: "objectiveCleared";
      readonly requestId: string;
      readonly sessionId: string;
      readonly sessionGeneration: bigint;
      /** False is the successful no-op for a newly created task with no Objective. */
      readonly cleared: boolean;
    };

/**
 * An eligible prepared draft adopts its original unused task on first input. Once the
 * session exists, typed slash commands expose it before command reconciliation
 * so rejection is recoverable in its Composer. The explicit Objective dialog
 * keeps Home mounted through set failure; createSession's authoritative refresh
 * already makes that task reachable, and the same full draft is restored there.
 */
export async function createSessionFromFirstInput(
  api: NewSessionFlowApi,
  session: NewSessionDraft,
  input: ComposerDraft,
  onCreated: (sessionId: string) => void | Promise<void>,
  lifecycle?: FirstInputLifecycle
): Promise<string> {
  const disposition = lifecycle?.disposition ?? { kind: "send" };
  if (lifecycle?.team && (disposition.kind !== "send" || session.nativeStart.kind !== "fresh")) {
    throw new Error("A team requires an ordinary first message in a new Lead task.");
  }
  assertFirstInputDisposition(api, disposition);
  const { sessionId, generation, creationGeneration } = await api.createSession(session);
  const revealBeforeAcceptance = disposition.kind !== "objective" || disposition.source === "slash";
  let presentationFailure: { readonly error: unknown } | undefined;
  let recoveryAttempted = false;
  let acceptance: FirstInputAcceptance;
  try {
    if (lifecycle?.team && (creationGeneration === undefined || generation === creationGeneration)) {
      await lifecycle.team.stage(sessionId, generation);
    }
    if (revealBeforeAcceptance) {
      try {
        await onCreated(sessionId);
      } catch (error) {
        presentationFailure = { error };
      }
    }
    if (creationGeneration !== undefined && generation !== creationGeneration) {
      throw new Error("The created task changed before its first input could be sent.");
    }
    await lifecycle?.beforeFirstInput?.(sessionId, generation);
    if (lifecycle?.team) {
      lifecycle.signal?.throwIfAborted();
      await lifecycle.team.prepare();
      lifecycle.signal?.throwIfAborted();
    }
    acceptance = await acceptFirstInput(
      api,
      session,
      sessionId,
      generation,
      input,
      disposition,
      lifecycle?.signal,
      () => { recoveryAttempted = true; }
    );
  } catch (error) {
    if (!recoveryAttempted && !pendingInputError(error)) {
      try {
        recoveryAttempted = true;
        await api.restoreFirstInputDraft(sessionId, input);
      } catch (recoveryError) {
        throw new AggregateError(
          [error, recoveryError],
          "The first input was not accepted and could not be restored to the created task draft."
        );
      }
    }
    throw error;
  }
  if (!revealBeforeAcceptance) {
    try {
      await onCreated(sessionId);
    } catch (error) {
      presentationFailure = { error };
    }
  }
  try { lifecycle?.onAccepted?.(acceptance); } catch { /* Local presentation/history cannot undo accepted input. */ }
  // The original input is already durable. A lost Worker receipt now belongs
  // exclusively to the team's recovery record, never to the Lead composer.
  await lifecycle?.team?.dispatch();
  if (presentationFailure !== undefined) throw presentationFailure.error;
  return sessionId;
}

/**
 * Managed dialogue creation is an explicit durable two-step operation. The
 * target is refreshed into the owner snapshot before Session creation, so a
 * second-step failure leaves a visible, recoverable target instead of a hidden
 * orphan or a fabricated project fallback.
 */
export async function createDelayedSessionFromFirstInput(
  api: ManagedDialogueFlowApi,
  draft: DelayedNewSessionDraft,
  input: ComposerDraft,
  onCreated: (sessionId: string) => void | Promise<void>,
  onManagedTargetCreated?: (targetId: string) => void,
  lifecycle?: FirstInputLifecycle
): Promise<string> {
  if (draft.importHistoryOnly && (draft.selection.kind !== "target" || draft.nativeStart.kind !== "attach")) {
    throw new Error("Importing history requires a selected project and native session.");
  }
  if (draft.selection.kind !== "target" && lifecycle?.disposition?.kind === "learn") {
    throw new Error("Skill learning requires a selected task environment.");
  }
  // Validate application ownership before a managed Dialogue Target can be
  // durably created; createSessionFromFirstInput repeats this at its own API
  // boundary for direct callers.
  assertFirstInputDisposition(api, lifecycle?.disposition ?? { kind: "send" });
  if (draft.selection.kind === "target") {
    if (draft.expectedTargetRevision === undefined || draft.expectedTargetRevision < 1n) {
      throw new Error("Project task creation requires the prepared Target revision.");
    }
    const session = {
      ...sessionDraft(draft),
      targetId: draft.selection.targetId,
      expectedTargetRevision: draft.expectedTargetRevision
    };
    if (draft.importHistoryOnly) {
      lifecycle?.signal?.throwIfAborted();
      const { sessionId } = await api.createSession(session);
      await onCreated(sessionId);
      return sessionId;
    }
    return createSessionFromFirstInput(api, session, input, onCreated, lifecycle);
  }
  const targetDraft: TargetDraft = {
    backendId: draft.selection.backendId,
    name: draft.name,
    workspaceKind: "managedDialogue",
    serverPath: "",
    createIfMissing: true
  };
  const prepared = lifecycle?.prepareDialogueTarget === undefined ? undefined : await lifecycle.prepareDialogueTarget(targetDraft);
  const targetId = prepared?.id ?? await api.createTarget(targetDraft);
  if (prepared === undefined) await api.refresh();
  else lifecycle?.signal?.throwIfAborted();
  onManagedTargetCreated?.(targetId);
  return createSessionFromFirstInput(api, {
    ...sessionDraft(draft), targetId, ...(prepared === undefined ? {} : { expectedTargetRevision: prepared.revision })
  }, input, onCreated, lifecycle);
}

function sessionDraft(draft: DelayedNewSessionDraft): Omit<NewSessionDraft, "targetId"> {
  return {
    ...(draft.operationId === undefined ? {} : { operationId: draft.operationId }),
    ...(draft.provisionalDraftId === undefined ? {} : { provisionalDraftId: draft.provisionalDraftId }),
    ...(draft.reuseProvisionalSessionId === undefined ? {} : { reuseProvisionalSessionId: draft.reuseProvisionalSessionId }),
    ...(draft.taskModelGroup === undefined ? {} : { taskModelGroup: draft.taskModelGroup }),
    name: draft.name,
    nativeStart: draft.nativeStart,
    providerId: draft.providerId,
    modelId: draft.modelId,
    ...(draft.effort === undefined ? {} : { effort: draft.effort }),
    fastMode: draft.fastMode,
    permissionMode: draft.permissionMode,
    planMode: draft.planMode,
    ...(draft.worktree === undefined ? {} : { worktree: draft.worktree })
  };
}

function assertFirstInputDisposition(api: NewSessionFlowApi, disposition: FirstInputDisposition): void {
  if (disposition.kind === "send") return;
  if (disposition.kind === "objective") {
    if (disposition.requestId.trim() === "") throw new Error("An Objective requires an invocation identity.");
    if (disposition.source === "slash" && typeof api.listCommands !== "function") {
      throw new Error("Objective commands are unavailable on this connection.");
    }
    if (disposition.action === "set" && typeof api.setObjective !== "function") {
      throw new Error("Objectives are unavailable on this connection.");
    }
    if (disposition.action === "clear"
      && (typeof api.getObjective !== "function" || typeof api.clearObjective !== "function")) {
      throw new Error("Objectives are unavailable on this connection.");
    }
    if (disposition.source === "dialog" && disposition.action !== "set") {
      throw new Error("The Objective dialog requires objective text.");
    }
    return;
  }
  if (typeof api.listCommands !== "function" || typeof api.startSkillLearning !== "function") {
    throw new Error("Skill learning is unavailable on this connection.");
  }
  if (disposition.requestId.trim() === "") throw new Error("Skill learning requires an invocation identity.");
  if (disposition.backendId.trim() === "") throw new Error("Skill learning requires a Backend identity.");
  if (disposition.evidence === "createdSession" && disposition.instruction !== ""
    || disposition.evidence === "freeText" && disposition.instruction.trim() === "") {
    throw new Error("The Skill learning input is invalid.");
  }
}

async function acceptFirstInput(
  api: NewSessionFlowApi,
  session: NewSessionDraft,
  sessionId: string,
  generation: bigint,
  input: ComposerDraft,
  disposition: FirstInputDisposition,
  signal: AbortSignal | undefined,
  onDraftRecoveryAttempt: () => void
): Promise<FirstInputAcceptance> {
  if (disposition.kind === "send") {
    await api.send(sessionId, input, { expectedGeneration: generation });
    return { kind: "sent", sessionId };
  }

  if (disposition.kind === "objective") {
    if (disposition.source === "slash") {
      // The newly-created runtime is the only slash-command authority. A
      // loaded native command wins even when Home advertised the app command.
      signal?.throwIfAborted();
      const commands = await api.listCommands!(sessionId, signal);
      signal?.throwIfAborted();
      if (runtimeCommandOwnsApplicationCommand(commands, "goal")) {
        await api.send(sessionId, input, { expectedGeneration: generation });
        return { kind: "sent", sessionId };
      }
    }
    if (disposition.action === "open") {
      // The invocation and all of its attachments remain the created task's
      // draft until an exact-fenced dialog save consumes them. A failed write
      // is not retried by the generic rejection recovery below.
      onDraftRecoveryAttempt();
      await api.restoreFirstInputDraft(sessionId, input);
      signal?.throwIfAborted();
      return {
        kind: "objectiveDialog",
        requestId: disposition.requestId,
        sessionId,
        sessionGeneration: generation,
        expectedDraft: input
      };
    }
    if (disposition.action === "clear") {
      signal?.throwIfAborted();
      const current = await api.getObjective!(sessionId, signal);
      signal?.throwIfAborted();
      if (current !== undefined) {
        if (current.sessionId !== sessionId || current.sessionGeneration !== generation) {
          throw new Error("The Objective owner changed before it could be cleared.");
        }
        await api.clearObjective!(current, signal);
        signal?.throwIfAborted();
      }
      return {
        kind: "objectiveCleared",
        requestId: disposition.requestId,
        sessionId,
        sessionGeneration: generation,
        cleared: current !== undefined
      };
    }
    if (disposition.action !== "set") throw new Error("The Objective command is invalid.");
    signal?.throwIfAborted();
    const objective = await api.setObjective!(
      sessionId,
      generation,
      disposition.text,
      disposition.limits,
      signal
    );
    signal?.throwIfAborted();
    return {
      kind: "objectiveSet",
      requestId: disposition.requestId,
      sessionId,
      sessionGeneration: generation,
      objective
    };
  }

  // The newly-created runtime is the only command authority. A loaded native
  // command wins even when the draft-route catalog advertised the app command.
  signal?.throwIfAborted();
  const commands = await api.listCommands!(sessionId, signal);
  signal?.throwIfAborted();
  if (runtimeCommandOwnsApplicationCommand(commands, "learn")) {
    await api.send(sessionId, input, { expectedGeneration: generation });
    return { kind: "sent", sessionId };
  }
  if (disposition.application.kind === "rejected") {
    throw new Error(disposition.application.reason === "hub"
      ? "Catalog Skill identifiers are not supported by /learn; describe what should be learned instead."
      : "The /learn command accepts text only; remove attachments and references before retrying.");
  }

  const run = requireStartedSkillLearningRun(await api.startSkillLearning!({
    requestId: disposition.requestId,
    targetId: session.targetId,
    instruction: disposition.instruction,
    ...(disposition.evidence === "createdSession" ? { sourceSessionId: sessionId } : {})
  }, signal), {
    backendId: disposition.backendId,
    targetId: session.targetId,
    source: disposition.evidence === "createdSession"
      ? { kind: "session", sessionId }
      : { kind: "text" }
  });
  signal?.throwIfAborted();
  return { kind: "learned", sessionId, run };
}
