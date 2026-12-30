import { createHash, randomUUID } from "node:crypto";
import { assertExtensionWorkerPlan, isExtensionTaskControlled, resolveExtensionWorkerPermissionMode, type ExtensionTaskSourceInput, type ExtensionTasks } from "./extension-tasks.js";
import { activeIncomingWorkers, incomingPairedWorker } from "./paired-worker-execution.js";
import { WORKER_QUESTION_DENIAL } from "./paired-worker-binding.js";
import { currentWorkerRuntimeSession } from "./worker-runtime-target.js";
import { assertPairedWorkerLabelAvailable } from "./collaboration-worker-label.js";
import { collaborationInputDelivery } from "./collaboration-input-delivery.js";
import { readWorkerDispatches } from "./worker-dispatch-receipts.js";
import { listAllQueueItems } from "./operational-pagination.js";
import type { CollaborationImageHandoff } from "./collaboration-image-handoff.js";
import { activePairedWorkerCount, pairedReportStillAuthorized, pairedWorkers, publicPairedWorker, type OutgoingPairedWorker, type WorkerReachability } from "./paired-worker-controller.js";

import { redactSecrets, toPublicError, type PermissionMode, type PromptInput, type PublicError, type SessionDescriptor } from "@joko/core";
import {
  createWorkerCapacityController,
  type CollaborationSettings,
  type WorkerCapacityController,
  type WorkerCapacityLease
} from "@joko/runtime-governance";
import {
  AuthorizationError,
  InvalidStateTransitionError,
  isTargetDeleted,
  OperationInProgressError,
  OperationPreviouslyFailedError,
  RevisionConflictError,
  StoreError,
  collaborationWorkerSessionOperationId,
  operationBodyHash,
  type CollaborationDispatchRecord,
  type CollaborationGoalRecord,
  type CollaborationGoalStatus,
  type CollaborationWorkerRecord,
  type MergeCollaborationDispatchesInput,
  type OperationalStore,
  type ProviderGroupStore,
  type QueueItemRecord,
  type StoredRun,
  type StoredSession
} from "@joko/store";

import { serviceSessionIdForOperation, type EnqueueResult, type SessionHost, type SessionRuntimeMutationResult } from "./session-host.js";
import { boundTaskModelGroupId } from "./task-model-groups.js";
import { assignedPartner, COLLABORATION_PARTNER_KEY, partnerSnapshot, type AssignedPartner, type CollaborationPartners, type SelectedPartner } from "./collaboration-partners.js";
import {
  assertWorkerWorkspacePlan, assertWorkerSourcePreference, planWorkerWorkspace, readWorkerWorkspaceBinding,
  WORKER_WORKSPACE_PLAN_KEY, type WorkerWorkspacePlan, type WorkerWorkspaceRequest, type WorkerWorkspaceView
} from "./collaboration-worker-workspace.js";

export interface CollaborationWorkerProjection extends CollaborationWorkerRecord {
  readonly partner?: AssignedPartner;
  readonly workspace?: WorkerWorkspaceView;
  readonly taskModelGroupId?: string;
}

export interface CollaborationGoalTreeView {
  readonly goal: CollaborationGoalRecord & { readonly leadPartner?: AssignedPartner };
  readonly pairedWorkers?: readonly ReturnType<typeof publicPairedWorker>[];
  readonly workers: readonly CollaborationWorkerProjection[];
  readonly queue: readonly {
    readonly dispatch: CollaborationDispatchRecord;
    readonly queueItem?: QueueItemRecord;
  }[];
  readonly focusedWorkerId?: string;
}

export interface CollaborationGoalAccessView {
  readonly goal: CollaborationGoalTreeView["goal"];
  readonly role: "lead" | "worker";
  readonly workerId?: string;
}

export type CollaborationGoalManagerErrorCode =
  | "DEVICE_LINK_ACCESS_REVOKED"
  | "PAIRED_WORKER_SELECTION_CHANGED"
  | "COLLABORATION_WORKER_CREATE_UNKNOWN"
  | "COLLABORATION_WORKER_WAKE_UNKNOWN"
  | "COLLABORATION_WORKER_STOP_UNKNOWN"
  | "COLLABORATION_WORKER_RELEASE_UNKNOWN"
  | "COLLABORATION_WORKER_ROUTE_UNAVAILABLE"
  | "REMOTE_WORKER_NOT_SUPPORTED"
  | "UNSUPPORTED_CAPABILITY"
  | "ROUTE_UNAVAILABLE"
  | "WORKER_NOT_MUTABLE"
  | "INVALID_ARGS";

export type CollaborationInterruptStopOutcome = "stopped" | "not_running" | "requested" | "unconfirmed" | "already_queued";

export class CollaborationGoalManagerError extends Error {
  constructor(readonly code: CollaborationGoalManagerErrorCode, message: string) {
    super(message);
    this.name = "CollaborationGoalManagerError";
  }
}

export interface CollaborationGoalManagerOptions {
  readonly partners?: CollaborationPartners;
  readonly assertWorkerAdmission?: (leadSessionId: string) => void;
  readonly pluginFollowUps?: () => Pick<ExtensionTasks, "noteWorkerFollowUp" | "workerFollowUp" | "admitWorkerFollowUp" | "modelDirectory" | "prepareWorkerModel">;
  readonly store: OperationalStore;
  readonly sessionHost: Pick<
    SessionHost,
    "createServiceSession" | "enqueueServiceInput" | "resume" | "abort" |
    "closeIfActive" | "isSessionActive"
  > & Partial<Pick<SessionHost, "captureToolWorkspace" | "supportsLocalWorkerWorkspace" | "collaborationGroupForSession" | "assertGroupWorkerCurrent"
    | "currentQueueDrain" | "requestQueueDrain" | "collaborationQueueAuthor" | "captureCollaborationSteer" | "dispatchSelectedCollaborationSteer"
    | "getSessionRuntimeControl" | "setSessionRuntimeControl" | "selectRuntimeModelGroup" | "taskModelComputers">>;
  readonly readSettings: () => CollaborationSettings;
  readonly now?: () => number;
  readonly idFactory?: () => string;
  readonly capacity?: WorkerCapacityController;
}

interface WorkerRouteInput {
  readonly targetId: string;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly effort?: string;
  readonly fastMode: boolean | "ultrafast";
  readonly permissionMode?: PermissionMode;
  readonly planMode: boolean;
}

interface LeadQueueSelection {
  operationId: string;
  goalId: string;
  leadId: string;
  workerRef?: string;
  queueItemId: string;
}
class WorkerModelComputerUnavailable extends Error {}

/** Owns Goal/lead/worker lifecycle and binds every lead message to the exact
 * durable worker Queue item before Backend dispatch can begin. */
export class CollaborationGoalManager {
  readonly partners: CollaborationPartners | undefined;
  readonly #modelComputerRetries = new Map<string, NodeJS.Timeout>();
  readonly #assertWorkerAdmission: CollaborationGoalManagerOptions["assertWorkerAdmission"];
  readonly #pluginFollowUps: CollaborationGoalManagerOptions["pluginFollowUps"];
  readonly #store: OperationalStore;
  readonly #sessionHost: CollaborationGoalManagerOptions["sessionHost"];
  readonly #readSettings: () => CollaborationSettings;
  readonly #now: () => number;
  readonly #idFactory: () => string;
  readonly #capacity: WorkerCapacityController;
  readonly #leases = new Map<string, WorkerCapacityLease>();
  readonly #locks = new Map<string, Promise<void>>();
  #unsubscribe?: () => void;
  #closed = false;

  constructor(options: CollaborationGoalManagerOptions) {
    this.partners = options.partners;
    this.#assertWorkerAdmission = options.assertWorkerAdmission;
    this.#pluginFollowUps = options.pluginFollowUps;
    this.#store = options.store;
    this.#sessionHost = options.sessionHost;
    this.#readSettings = options.readSettings;
    this.#now = options.now ?? Date.now;
    this.#idFactory = options.idFactory ?? randomUUID;
    this.#capacity = options.capacity ?? createWorkerCapacityController({
      readSettings: this.#readSettings,
      releaseIdleWorker: (lease) => this.#releaseIdleLease(lease),
      now: this.#now
    });
  }

  async initialize(): Promise<void> {
    this.#assertOpen();
    if (this.#unsubscribe !== undefined) return;
    this.#recoverInterruptedLifecycleEffects();
    const workers = this.#store.listCollaborationWorkers({ includeArchived: true });
    for (const worker of workers) {
      if (occupiesCapacity(worker)) this.#restoreLease(worker);
    }
    for (const worker of workers) {
      if (worker.status === "provisioning") {
        await this.#withLock(worker.id, () => this.#resumeProvisioning(worker.id, true)).catch(() => undefined);
      } else if (worker.status === "stopping") {
        await this.#withLock(worker.id, () => this.#resumeStop(worker.id, true)).catch(() => undefined);
      }
    }
    for (const worker of this.#store.listCollaborationWorkers()) {
      await this.#ensureInitialAssignment(worker.id).catch(() => undefined);
    }
    this.#recoverPreparingDispatches();
    for (const worker of this.#store.listCollaborationWorkers()) this.#reconcileWorker(worker.id);
    await this.#capacity.sweepIdle().catch(() => undefined);
    this.#unsubscribe = this.#store.subscribe((event) => {
      if (event.sessionId === undefined) return;
      const worker = this.#store.findCollaborationWorkerBySession(event.sessionId);
      if (worker === undefined) return;
      void this.#withLock(worker.id, async () => { this.#reconcileWorker(worker.id); }).catch(() => undefined);
    });
  }

  listGoals(options: {
    readonly leadSessionId?: string;
    readonly includeArchived?: boolean;
  } = {}): readonly CollaborationGoalTreeView["goal"][] {
    this.#assertOpen();
    const statuses: readonly CollaborationGoalStatus[] | undefined = options.includeArchived === true
      ? undefined
      : ["active", "completed", "stopped", "failed"];
    return this.#store.listCollaborationGoals({
      ...(options.leadSessionId === undefined ? {} : { leadSessionId: options.leadSessionId }),
      ...(statuses === undefined ? {} : { statuses })
    }).map(goal => this.#projectGoal(goal));
  }

  workerDispatches(sessionId: string, generation: bigint | undefined, runIds: readonly string[], access: readonly CollaborationGoalAccessView[]) {
    this.#assertOpen();
    return readWorkerDispatches(this.#store, sessionId, generation, runIds,
      new Set(access.flatMap(entry => entry.role === "lead" ? [entry.goal.id] : [])));
  }

  listGoalAccessForSession(input: {
    readonly sessionId: string;
    readonly includeArchived?: boolean;
  }): readonly CollaborationGoalAccessView[] {
    this.#assertOpen();
    this.#store.getSession(input.sessionId);
    const worker = this.#store.findCollaborationWorkerBySession(input.sessionId);
    const led = this.listGoals({
      leadSessionId: input.sessionId,
      includeArchived: input.includeArchived
    });
    if (worker !== undefined && led.length > 0) {
      throw new StoreError("A collaboration Session cannot be both a lead and a worker.");
    }
    if (worker !== undefined) {
      const goal = this.#store.getCollaborationGoal(worker.goalId);
      if (goal.status === "archived" && input.includeArchived !== true) return [];
      return [{ goal: this.#projectGoal(goal), role: "worker", workerId: worker.id }];
    }
    return led.map((goal) => ({ goal, role: "lead" }));
  }

  getTreeForSession(goalId: string, viewerSessionId: string, reachable?: WorkerReachability): CollaborationGoalTreeView {
    this.#assertOpen();
    const goal = this.#store.getCollaborationGoal(goalId);
    const worker = this.#store.findCollaborationWorkerBySession(viewerSessionId);
    if (goal.leadSessionId !== viewerSessionId && worker?.goalId !== goal.id) {
      throw new AuthorizationError("The Session does not belong to this collaboration Goal.");
    }
    const tree = this.getTree(goal.id, viewerSessionId === goal.leadSessionId ? reachable : undefined);
    return viewerSessionId === goal.leadSessionId ? tree : { ...tree, pairedWorkers: [] };
  }

  getTree(goalId: string, reachable?: WorkerReachability): CollaborationGoalTreeView {
    this.#assertOpen();
    const goal = this.#store.getCollaborationGoal(goalId);
    for (const worker of this.#store.listCollaborationWorkers({ goalId, includeArchived: true })) {
      this.#reconcileWorker(worker.id);
    }
    return this.#tree(goal.id, reachable);
  }

  captureLeadForExecutionDevice(goalId: string, leadSessionId: string): () => void {
    return this.#captureLeadForDevice(goalId, leadSessionId);
  }

  captureDraftLeadForExecutionDevice(draft: import("@joko/contracts").CollaborationDraftLead): () => void {
    if (!draft.targetId || !draft.backendId || !draft.expectedTargetRevision?.value || (draft.sessionId === undefined) !== (draft.expectedSessionGeneration === undefined)) {
      throw new StoreError("Select the original Lead project and backend before reading execution computers.");
    }
    const current = () => {
      this.#assertOpen();
      const target = this.#store.getTarget(draft.targetId), backend = this.#store.getBackend(draft.backendId).descriptor;
      if (target.revision !== draft.expectedTargetRevision!.value || isTargetDeleted(target) || !target.descriptor.trusted || target.descriptor.remoteWorkspace
        || target.descriptor.backendId !== backend.id || backend.health === "unavailable" || BigInt(backend.instanceGeneration) !== draft.expectedBackendGeneration) {
        throw new AuthorizationError("The original Lead project or backend is no longer available.");
      }
      if (draft.sessionId !== undefined) {
        const session = this.#store.getSession(draft.sessionId).descriptor;
        if (session.archived || session.deletedAt !== undefined || session.targetId !== draft.targetId || session.backendId !== draft.backendId
          || BigInt(session.binding.generation) !== draft.expectedSessionGeneration || !this.ownsRuntimeRoute(session) || isExtensionTaskControlled(this.#store, session.id)
          || incomingPairedWorker(this.#store, session.id) || this.#store.findCollaborationWorkerBySession(session.id)
          || this.#store.listCollaborationGoals({ leadSessionId: session.id, statuses: ["active"] }).length) {
          throw new AuthorizationError("Only the current ordinary Lead task can preview its execution computers.");
        }
        this.#assertWorkerAdmission?.(session.id);
      }
    };
    current(); return current;
  }

  captureLeadForPairedReceipt(worker: OutgoingPairedWorker): () => void {
    return this.#captureLeadForDevice(worker.goalId, worker.leadSessionId, worker);
  }

  #captureLeadForDevice(goalId: string, leadSessionId: string, receipt?: OutgoingPairedWorker): () => void {
    const goal = this.#store.getCollaborationGoal(goalId);
    if (goal.leadSessionId !== leadSessionId) throw new AuthorizationError("Only the owning Lead can select an execution computer.");
    const targetRevision = this.#store.getTarget(goal.targetId).revision;
    const current = () => {
      this.#assertOpen();
      const active = this.#store.getCollaborationGoal(goalId), lead = this.#store.getSession(leadSessionId).descriptor;
      const project = this.#store.getTarget(goal.targetId);
      // Only a previously authorized receipt may outlive its Backend process. Its durable
      // Lead Session, original project authority and today's permissions must still agree.
      const ownerCurrent = receipt?.leadNativeBinding
        ? receipt.leadNativeBinding.opaqueRef === lead.binding.opaqueRef && receipt.leadNativeBinding.nativeSessionId === lead.binding.nativeSessionId
        : lead.binding.generation === goal.sessionGeneration;
      if (active.status !== "active" || active.leadSessionId !== leadSessionId || lead.archived || lead.deletedAt !== undefined
        || lead.targetId !== project.descriptor.id || lead.backendId !== goal.backendId || !this.ownsRuntimeRoute(lead)
        || project.revision !== targetRevision || !ownerCurrent || active.sessionGeneration !== goal.sessionGeneration
        || (receipt ? project.revision.toString() !== receipt.leadProjectRevision
          : this.#store.getBackend(goal.backendId).descriptor.instanceGeneration !== goal.backendInstanceGeneration)
        || isExtensionTaskControlled(this.#store, leadSessionId)) throw new AuthorizationError("The Lead no longer owns this execution-device selection.");
      this.#assertWorkerAdmission?.(leadSessionId);
    };
    current();
    return current;
  }

  initialTaskReceipt(worker: CollaborationWorkerRecord): {
    state: "none" | "queued" | "delivered" | "unknown" | "not_delivered"; queueItemId?: string;
  } {
    const creation = this.#store.getOperation(worker.createOperationId);
    if (!isRecord(creation.body) || typeof creation.body["assignment"] !== "string") {
      throw new StoreError("The worker's original assignment snapshot is unavailable.");
    }
    if (!creation.body["assignment"].trim()) return { state: "none" };
    const dispatch = this.#store.findCollaborationDispatchByOperation(serviceOperationId(worker.createOperationId, "initial-assignment"));
    if (!dispatch?.queueItemId) return { state: worker.status === "dispatch_unknown" ? "unknown" : "not_delivered" };
    const item = this.#store.getQueueItem(dispatch.queueItemId);
    if (item.state === "accepted") return { state: "queued", queueItemId: item.id };
    if (item.backendAcceptedAt !== undefined || item.state === "completed" || item.state === "backend_accepted") return { state: "delivered" };
    if (item.state === "dispatching" || item.state === "dispatch_unknown") return { state: "unknown" };
    return { state: "not_delivered" };
  }

  #assertPluginWorkerPlan(store: OperationalStore, leadId: string, input: Parameters<typeof assertExtensionWorkerPlan>[2]) {
    if (!isExtensionTaskControlled(store, leadId)) return false;
    return assertExtensionWorkerPlan(store, leadId, input, this.#pluginFollowUps?.().modelDirectory);
  }

  ownsRuntimeRoute(session: SessionDescriptor): boolean {
    this.#sessionHost.assertGroupWorkerCurrent?.(session.id);
    const target = this.#store.getTarget(session.targetId);
    if (!target.descriptor.trusted || isTargetDeleted(target)) return false;
    if (target.descriptor.backendId === session.backendId) return true;
    if (isExtensionTaskControlled(this.#store, session.id)) return false;
    if (this.#sessionHost.collaborationGroupForSession?.(session)) return true;
    // A native handoff keeps the original workspace. Only the exact Worker
    // adopted by its active team may report from another Backend there.
    const worker = this.#store.findCollaborationWorkerBySession(session.id);
    if (!worker || worker.targetId !== session.targetId || worker.backendId !== session.backendId
      || worker.sessionGeneration !== session.binding.generation) return false;
    this.#store.captureRuntimeWorkerBinding(session.id, worker.id);
    return true;
  }

  createGoal(input: {
    readonly leadPartner?: SelectedPartner;
    readonly operationId: string;
    readonly leadSessionId: string;
    readonly expectedSessionGeneration: number;
    readonly title: string;
    readonly objective: string;
    readonly maximumWorkers?: number;
    readonly onCreated?: (store: OperationalStore, goal: CollaborationGoalRecord) => void;
  }): CollaborationGoalTreeView {
    this.#assertOpen();
    const goalId = collaborationId("goal", this.#idFactory());
    const { onCreated, ...operationInput } = input;
    const execution = this.#store.runOperation(
      {
        id: input.operationId,
        kind: "create_collaboration_goal",
        body: { ...operationInput, maximumWorkers: input.maximumWorkers ?? null }
      },
      (store) => {
        if (incomingPairedWorker(store, input.leadSessionId)) throw new AuthorizationError("An executing Worker cannot lead a nested Goal.");
        const partner = input.leadPartner && this.#capturePartner(input.leadPartner, input.leadSessionId,
          store.getSession(input.leadSessionId).descriptor.targetId);
        const goal = store.createCollaborationGoal({
          id: goalId,
          leadId: collaborationId("lead", this.#idFactory()),
          leadSessionId: input.leadSessionId,
          expectedSessionGeneration: input.expectedSessionGeneration,
          title: input.title,
          objective: input.objective,
          ...(input.maximumWorkers === undefined ? {} : { maximumWorkers: input.maximumWorkers }),
          createdAt: this.#now()
        });
        if (partner) store.setSetting("service", goal.id, COLLABORATION_PARTNER_KEY, partnerSnapshot(partner));
        onCreated?.(store, goal);
        return { goalId: goal.id };
      }
    );
    return this.#tree(execution.value.goalId);
  }

  async setGoalStatus(input: {
    readonly operationId: string;
    readonly goalId: string;
    readonly callerLeadSessionId: string;
    readonly expectedRevision: bigint;
    readonly status: Exclude<CollaborationGoalStatus, "active">;
    readonly signal?: AbortSignal;
    readonly retirePairedWorkers?: (options: {
      readonly operationId: string;
      readonly goalId: string;
      readonly callerLeadSessionId: string;
      readonly stopBeforeArchive: boolean;
      readonly signal?: AbortSignal;
    }, assertCaller?: () => void) => Promise<void>;
  }, assertCaller?: () => void): Promise<CollaborationGoalTreeView> {
    return this.#withLock(`goal:${input.goalId}`, async () => {
      this.#assertOpen();
      assertCaller?.();
      const operation = {
        id: input.operationId,
        kind: "set_collaboration_goal_status",
        body: {
          operationId: input.operationId,
          goalId: input.goalId,
          callerLeadSessionId: input.callerLeadSessionId,
          expectedRevision: input.expectedRevision.toString(10),
          status: input.status
        }
      };
      if (this.#store.findOperation<{ readonly goalId: string }>(input.operationId) !== undefined) {
        const replay = this.#store.runOperation<{ readonly goalId: string }>(operation, () => {
          throw new StoreError("A persisted collaboration Goal status operation unexpectedly executed twice.");
        });
        return this.#tree(replay.value.goalId);
      }

      const current = this.#store.getCollaborationGoal(input.goalId);
      if (current.leadSessionId !== input.callerLeadSessionId) {
        throw new AuthorizationError("Only the collaboration Goal lead Session can change its status.");
      }
      if (current.revision !== input.expectedRevision) {
        throw new RevisionConflictError(
          "Collaboration Goal",
          current.id,
          input.expectedRevision,
          current.revision
        );
      }
      const transitionAllowed = current.status === input.status
        || (current.status === "active" && ["completed", "stopped", "failed"].includes(input.status))
        || (["completed", "stopped", "failed"].includes(current.status) && input.status === "archived");
      if (!transitionAllowed) {
        throw new StoreError(`A collaboration Goal cannot transition from ${current.status} to ${input.status}.`);
      }
      if (current.status !== input.status && activePairedWorkerCount(this.#store, current.id)) {
        if (input.retirePairedWorkers !== undefined) {
          await input.retirePairedWorkers({
            operationId: input.operationId,
            goalId: input.goalId,
            callerLeadSessionId: input.callerLeadSessionId,
            stopBeforeArchive: input.status !== "archived",
            ...(input.signal === undefined ? {} : { signal: input.signal })
          }, assertCaller);
        }
        if (activePairedWorkerCount(this.#store, current.id)) {
          throw new StoreError("Release or archive the paired Workers before ending their Goal.");
        }
      }
      input.signal?.throwIfAborted();
      if (current.status !== input.status && input.status === "stopped") {
        await this.#retireGoalWorkers(input, true, assertCaller);
      } else if (current.status !== input.status && input.status === "archived") {
        await this.#retireGoalWorkers(input, false, assertCaller);
      }
      assertCaller?.();
      input.signal?.throwIfAborted();
      const execution = this.#store.runOperation(
        operation,
        (store) => ({
          goalId: store.updateCollaborationGoalStatus({
            goalId: input.goalId,
            callerLeadSessionId: input.callerLeadSessionId,
            expectedRevision: input.expectedRevision,
            status: input.status,
            updatedAt: this.#now()
          }).id
        })
      );
      return this.#tree(execution.value.goalId);
    });
  }

  resolveDefaultWorkerPermissionMode(targetId: string, leadPermission: PermissionMode, leadSessionId: string): PermissionMode {
    if (isExtensionTaskControlled(this.#store, leadSessionId)) {
      return resolveExtensionWorkerPermissionMode(this.#store, leadSessionId) ?? leadPermission;
    }
    return this.#projectPermission(targetId);
  }

  #projectPermission(targetId: string): PermissionMode {
    const saved = this.#readSettings().defaultWorkerPermissionMode;
    if (!saved) return "ask";
    const target = this.#store.findTarget(targetId);
    if (!target) return "ask";
    const backend = this.#store.listBackends().find((entry) => entry.descriptor.id === target.descriptor.backendId);
    const permissionModes = backend?.descriptor.capabilities.get("permission.modes");
    if (!permissionModes?.supported || (permissionModes.options && !permissionModes.options.includes(saved))) return "ask";
    return saved;
  }

  async previewWorkerProject(lead: import("@joko/contracts").CollaborationDraftLead, targetId: string,
    request: WorkerWorkspaceRequest, signal: AbortSignal) {
    const current = this.captureDraftLeadForExecutionDevice(lead);
    const target = this.#store.getTarget(targetId);
    if (isTargetDeleted(target)) throw new AuthorizationError("The Worker project is unavailable.");
    const plan = await planWorkerWorkspace({ store: this.#store, draftLeadTargetId: lead.targetId, target: target.descriptor, request, signal });
    current();
    return this.#workerProjectReview(lead.targetId, plan);
  }

  #workerProjectReview(leadTargetId: string, plan?: WorkerWorkspacePlan) {
    if (!plan) throw new StoreError("Choose a local Worker project before continuing.");
    assertWorkerWorkspacePlan(this.#store, plan);
    const describe = (id: string) => {
      const target = this.#store.getTarget(id);
      const backend = this.#store.getBackend(target.descriptor.backendId).descriptor;
      if (isTargetDeleted(target) || !target.descriptor.trusted || target.descriptor.remoteWorkspace || backend.health === "unavailable") {
        throw new AuthorizationError("The reviewed project or Backend is unavailable.");
      }
      return { targetId: id, targetRevision: target.revision.toString(), backendId: backend.id, backendGeneration: backend.instanceGeneration };
    };
    const project = describe(plan.targetId);
    const defaultPermissionMode = this.#projectPermission(plan.targetId);
    const projectFingerprint = operationBodyHash({
      version: 1, lead: describe(leadTargetId), project, defaultPermissionMode,
      savedPermission: this.#readSettings().defaultWorkerPermissionMode,
      root: plan.projectRoot, directory: plan.realDirectory, checkout: plan.worktreeRoot ?? null,
      sourceRef: plan.sourceRef ?? null, commit: plan.sourceCommit ?? null,
      sourceKind: plan.sourceKind, preferenceRevision: plan.preferenceRevision
    });
    return { ...project, defaultPermissionMode, projectFingerprint, workingDirectory: plan.realDirectory,
      ...(plan.sourceCommit && { sourceCommit: plan.sourceCommit, sourceRef: plan.sourceRef, sourceKind: plan.sourceKind }) };
  }

  #assertWorkerReview(leadTargetId: string, plan: WorkerWorkspacePlan | undefined, fingerprint: unknown) {
    if (fingerprint !== undefined && this.#workerProjectReview(leadTargetId, plan).projectFingerprint !== fingerprint) {
      throw new AuthorizationError("The Worker project, source revision or permission default changed. Review the member again.");
    }
  }

  async createWorker(input: {
    readonly leadInput?: ExtensionTaskSourceInput;
    readonly expectedProjectFingerprint?: string;
    readonly partner?: SelectedPartner;
    readonly inheritPartnerSpeed?: true;
    readonly operationId: string;
    readonly goalId: string;
    readonly callerLeadSessionId: string;
    readonly expectedGoalRevision: bigint;
    readonly parentWorkerId?: string;
    readonly label: string;
    readonly role: string;
    readonly assignment: string;
    readonly taskModelGroupId?: string;
    readonly route: WorkerRouteInput;
    readonly workspace?: WorkerWorkspaceRequest;
    readonly images?: CollaborationImageHandoff;
    readonly signal?: AbortSignal;
  }, assertCaller?: () => void, source: "owner" | "lead-tool" = "owner"): Promise<{ readonly tree: CollaborationGoalTreeView; readonly worker: CollaborationWorkerRecord }> {
    return this.#withLock(`goal:${input.goalId}`, async () => {
      this.#assertOpen();
      const assertCurrent = () => { input.signal?.throwIfAborted(); assertCaller?.(); input.images?.assertCurrent(); };
      assertCurrent();
      const existing = this.#store.findCollaborationWorkerByCreateOperation(input.operationId);
      if (existing !== undefined) {
        this.#assertWorkerOperationBody(input.operationId, createWorkerOperationBody(input));
        const worker = await this.#withLock(existing.id, () => {
          const current = this.#store.getCollaborationWorker(existing.id);
          const operation = this.#store.getOperation(input.operationId);
          const uncertainCreation = current.status === "dispatch_unknown" && current.lastError?.code === "COLLABORATION_WORKER_CREATE_UNKNOWN";
          if (operation.status === "failed" && !(uncertainCreation && interruptedEffect(operation.error))) {
            throw new OperationPreviouslyFailedError(operation.id, operation.error);
          }
          if (occupiesCapacity(current)) this.#ensureRestoredLease(current);
          return this.#resumeProvisioning(current.id, false, assertCurrent);
        });
        assertCurrent();
        const assigned = await this.#ensureInitialAssignment(worker.id, assertCurrent);
        assertCurrent();
        return { tree: this.#tree(assigned.goalId), worker: assigned };
      }

      const goal = this.#store.getCollaborationGoal(input.goalId);
      const lead = this.#store.getSession(goal.leadSessionId).descriptor;
      const resolvedPermissionMode = input.route.permissionMode
        ?? this.resolveDefaultWorkerPermissionMode(input.route.targetId, lead.permissionMode, input.callerLeadSessionId);
      const assertWorkerPermission = () => {
        if (resolvedPermissionMode === "ask" || source === "owner" && input.route.permissionMode !== undefined
          || isExtensionTaskControlled(this.#store, input.callerLeadSessionId)) return;
        if (resolvedPermissionMode !== this.resolveDefaultWorkerPermissionMode(input.route.targetId, lead.permissionMode, input.callerLeadSessionId)) {
          throw new AuthorizationError("The Worker permission mode must be approved by the owner.");
        }
      };
      assertWorkerPermission();
      const resolvedRoute = { ...input.route, permissionMode: resolvedPermissionMode };
      this.#assertWorkerAdmission?.(input.callerLeadSessionId);
      this.#assertPluginWorkerPlan(this.#store, input.callerLeadSessionId, { ...input, route: resolvedRoute });
      if (input.taskModelGroupId !== undefined) {
        const id = input.taskModelGroupId;
        if (!id || id !== id.trim() || id.length > 96 || /[\p{Cc}\u2028\u2029]/u.test(id)) {
          throw new StoreError("Invalid Worker task model group ID.");
        }
        if (input.route.providerId !== undefined || input.route.modelId !== undefined) {
          throw new StoreError("Choose either a Worker task model group or a concrete Provider and model.");
        }
      }
      if (isExtensionTaskControlled(this.#store, input.callerLeadSessionId) && input.workspace !== undefined) {
        throw new AuthorizationError("A plugin worker plan cannot expand its approved project directory.");
      }
      const target = this.#store.getTarget(input.route.targetId);
      if (goal.leadSessionId !== input.callerLeadSessionId || lead.binding.generation !== goal.sessionGeneration) {
        throw new AuthorizationError("The worker must be created by the current Goal lead.");
      }
      const assertWorkerHost = () => {
        const project = this.#store.getTarget(input.route.targetId).descriptor;
        const ssh = lead.remoteWorkspace?.kind === "ssh" || this.#store.getTarget(lead.targetId).descriptor.remoteWorkspace?.kind === "ssh"
          || project.remoteWorkspace?.kind === "ssh";
        if (ssh && (input.partner || input.taskModelGroupId || this.#store.getBackend(project.backendId).descriptor.adapterKind === "plugin-acp")) {
          throw new AuthorizationError("An SSH Worker cannot use a local plugin, Partner or model group.");
        }
      };
      assertWorkerHost();
      const capturePartner = () => input.partner && this.#capturePartner(input.partner, lead.id, target.descriptor.id);
      const partner = capturePartner();
      const usePartnerModel = partner && input.taskModelGroupId === undefined
        && input.route.providerId === undefined && input.route.modelId === undefined;
      const primary = usePartnerModel ? partner.capabilities.modelChain[0] : undefined;
      if (usePartnerModel && (!primary || !primary.taskModelGroupId && primary.backendId !== target.descriptor.backendId)) {
        throw new StoreError("Choose a model for this project Backend or a project matching the Partner's primary model.");
      }
      if (input.images && (!input.assignment.trim() || target.descriptor.remoteWorkspace
        || this.#store.getBackend(target.descriptor.backendId).descriptor.capabilities.get("input.image")?.supported !== true)) {
        throw new StoreError("Initial images require an assignment and a local Worker Backend that accepts images.");
      }
      const workspace = await planWorkerWorkspace({ store: this.#store, lead, target: target.descriptor,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        ...(input.workspace === undefined ? {} : { request: input.workspace }),
        ...(target.descriptor.id !== lead.targetId || this.#sessionHost.captureToolWorkspace === undefined
          || this.#sessionHost.supportsLocalWorkerWorkspace?.() !== true ? {} : {
          captureLead: () => this.#sessionHost.captureToolWorkspace!({ sessionId: lead.id, targetId: lead.targetId, generation: lead.binding.generation })
        }) });
      assertCurrent();
      this.#assertWorkerReview(lead.targetId, workspace, input.expectedProjectFingerprint);
      const workerId = collaborationId("worker", this.#idFactory());
      const lease = await this.#capacity.acquire(goal.id, workerId);
      let reserved = false;
      let staged: Awaited<ReturnType<CollaborationImageHandoff["stage"]>> | undefined;
      try {
        const settings = this.#readSettings();
        assertCurrent();
        if (input.images) staged = await input.images.stage();
        const body = createWorkerOperationBody(input);
        const claim = this.#store.claimDeferredEffectOperation<{ readonly workerId: string }>(
          { id: input.operationId, kind: "create_collaboration_worker", body },
          (store) => {
            assertCurrent();
            this.#assertWorkerAdmission?.(input.callerLeadSessionId);
            assertWorkerPermission();
            assertWorkerHost();
            this.#assertWorkerReview(lead.targetId, workspace, input.expectedProjectFingerprint);
            const goalLimitCountsRuntimes = this.#assertPluginWorkerPlan(store, input.callerLeadSessionId, { ...input, route: resolvedRoute });
            const currentPartner = capturePartner();
            if (currentPartner) store.setSetting("service", workerId, COLLABORATION_PARTNER_KEY, partnerSnapshot(currentPartner));
            const paired = pairedWorkers(store);
            assertPairedWorkerLabelAvailable(goal.id, input.label, paired);
            const incomingCount = activeIncomingWorkers(store).length;
            if (paired.length || incomingCount) {
              const team = paired.filter(({ worker }) => worker.goalId === goal.id && worker.state !== "archived" && worker.state !== "released" && !worker.openingRejected);
              const local = store.listCollaborationWorkers({ includeArchived: true });
              if (local.filter(occupiesCapacity).length + incomingCount + activePairedWorkerCount(store) >= settings.workerHardLimit
                || goal.maximumWorkers !== undefined && team.length + local.filter(worker => worker.goalId === goal.id && worker.status !== "archived").length >= goal.maximumWorkers) {
                throw new StoreError("The collaboration worker limit is reached.");
              }
            }
            if (workspace) {
              assertWorkerWorkspacePlan(store, workspace);
              assertWorkerSourcePreference(store, workspace);
              store.setSetting("service", workerId, WORKER_WORKSPACE_PLAN_KEY, workspace);
            }
            store.reserveCollaborationWorker({
              id: workerId,
              goalId: goal.id,
              callerLeadSessionId: input.callerLeadSessionId,
              expectedGoalRevision: input.expectedGoalRevision,
              createOperationId: input.operationId,
              backendId: target.descriptor.backendId,
              ...resolvedRoute,
              ...(primary && !primary.taskModelGroupId && { providerId: primary.providerId, modelId: primary.modelId }),
              ...(primary && { effort: resolvedRoute.effort ?? primary.effort, fastMode: input.inheritPartnerSpeed ? primary.fastMode : resolvedRoute.fastMode }),
              targetId: target.descriptor.id,
              ...(input.parentWorkerId === undefined ? {} : { parentWorkerId: input.parentWorkerId }),
              label: input.label,
              role: input.role,
              assignment: input.assignment,
              softLimit: settings.workerSoftLimit,
              hardLimit: settings.workerHardLimit,
              goalLimitCountsRuntimes,
              createdAt: this.#now()
            });
            if (staged) store.holdCollaborationInitialImages(workerId, input.images!.digest, staged.images);
          }
        );
        if (!claim.claimed) {
          this.#capacity.release(lease.leaseId);
          const worker = this.#store.getCollaborationWorker(claim.value.workerId);
          this.#ensureRestoredLease(worker);
          return { tree: this.#tree(worker.goalId), worker };
        }
        reserved = true;
        this.#leases.set(workerId, lease);
        const worker = await this.#withLock(workerId, () => this.#resumeProvisioning(workerId, false, assertCurrent));
        assertCurrent();
        const assigned = await this.#ensureInitialAssignment(worker.id, assertCurrent, source === "lead-tool" ? input.leadInput : undefined);
        assertCurrent();
        return { tree: this.#tree(assigned.goalId), worker: assigned };
      } catch (error) {
        if (!reserved) this.#capacity.release(lease.leaseId);
        throw error;
      } finally {
        if (!reserved) staged?.release();
      }
    });
  }

  updateWorker(input: {
    readonly operationId: string;
    readonly workerId: string;
    readonly callerLeadSessionId: string;
    readonly expectedRevision: bigint;
    readonly label?: string;
    readonly role?: string;
    readonly assignment?: string;
  }): { readonly tree: CollaborationGoalTreeView; readonly worker: CollaborationWorkerRecord } {
    this.#assertOpen();
    const execution = this.#store.runOperation(
      {
        id: input.operationId,
        kind: "update_collaboration_worker",
        body: { ...input, expectedRevision: input.expectedRevision.toString(10) }
      },
      (store) => {
        const current = store.getCollaborationWorker(input.workerId);
        this.#assertWorkerAdmission?.(input.callerLeadSessionId);
        this.#assertPluginWorkerPlan(store, input.callerLeadSessionId, { ...current, existingWorkerId: current.id,
          label: input.label ?? current.label, assignment: input.assignment ?? current.assignment, route: current });
        if (input.label !== undefined && store.getCollaborationGoal(current.goalId).leadSessionId === input.callerLeadSessionId) {
          assertPairedWorkerLabelAvailable(current.goalId, input.label, pairedWorkers(store, current.goalId));
        }
        const worker = store.updateCollaborationWorkerAssignment({
          workerId: input.workerId,
          callerLeadSessionId: input.callerLeadSessionId,
          expectedRevision: input.expectedRevision,
          ...(input.label === undefined ? {} : { label: input.label }),
          ...(input.role === undefined ? {} : { role: input.role }),
          ...(input.assignment === undefined ? {} : { assignment: input.assignment }),
          updatedAt: this.#now()
        });
        return { workerId: worker.id, goalId: worker.goalId };
      }
    );
    const worker = this.#store.getCollaborationWorker(execution.value.workerId);
    return { tree: this.#tree(execution.value.goalId), worker };
  }

  focusWorker(input: {
    readonly operationId: string;
    readonly goalId: string;
    readonly callerLeadSessionId: string;
    readonly workerId?: string;
    readonly expectedWorkerRevision?: bigint;
  }): CollaborationGoalTreeView {
    this.#assertOpen();
    const execution = this.#store.runOperation(
      {
        id: input.operationId,
        kind: "focus_collaboration_worker",
        body: {
          ...input,
          expectedWorkerRevision: input.expectedWorkerRevision?.toString(10) ?? null
        }
      },
      (store) => {
        store.focusCollaborationWorker({
          goalId: input.goalId,
          callerLeadSessionId: input.callerLeadSessionId,
          ...(input.workerId === undefined ? {} : { workerId: input.workerId }),
          ...(input.expectedWorkerRevision === undefined
            ? {}
            : { expectedWorkerRevision: input.expectedWorkerRevision }),
          updatedAt: this.#now()
        });
        return { goalId: input.goalId };
      }
    );
    return this.#tree(execution.value.goalId);
  }

  async wakeWorker(input: {
    readonly operationId: string;
    readonly workerId: string;
    readonly callerLeadSessionId: string;
    readonly expectedRevision: bigint;
    readonly expectedSessionGeneration: number;
  }, assertCaller?: () => void): Promise<{ readonly tree: CollaborationGoalTreeView; readonly worker: CollaborationWorkerRecord }> {
    return this.#withLock(input.workerId, async () => {
      assertCaller?.();
      const operation = {
        id: input.operationId,
        kind: "wake_collaboration_worker",
        body: { ...input, expectedRevision: input.expectedRevision.toString(10) }
      };
      if (this.#store.findOperation<{ readonly workerId: string }>(input.operationId) !== undefined) {
        const replay = this.#store.runOperation<{ readonly workerId: string }>(operation, () => {
          throw new StoreError("A persisted collaboration worker wake operation unexpectedly executed twice.");
        });
        const worker = this.#store.getCollaborationWorker(replay.value.workerId);
        return { tree: this.#tree(worker.goalId), worker };
      }
      const current = this.#store.getCollaborationWorker(input.workerId);
      const assertCurrent = () => { assertCaller?.(); const worker = this.#store.getCollaborationWorker(input.workerId); this.#assertWorkerAdmission?.(input.callerLeadSessionId);
        if (worker.sessionId) this.#sessionHost.assertGroupWorkerCurrent?.(worker.sessionId);
        this.#assertPluginWorkerPlan(this.#store, input.callerLeadSessionId, { ...worker, existingWorkerId: worker.id, route: worker }); };
      assertCurrent();
      const currentGoal = this.#store.getCollaborationGoal(current.goalId);
      if (currentGoal.leadSessionId !== input.callerLeadSessionId) {
        throw new AuthorizationError("Only the collaboration Goal lead Session can wake a worker.");
      }
      if (currentGoal.status !== "active") {
        throw new StoreError("Only the active collaboration lead can wake a worker.");
      }
      assertWorkerRevision(current, input.expectedRevision);
      if (current.sessionGeneration !== input.expectedSessionGeneration) {
        throw new StoreError("The collaboration worker Session generation changed before wake.");
      }
      if (!current.runtimeReleased) {
        const execution = this.#store.runOperation<{ readonly workerId: string }>(
          operation,
          () => ({ workerId: current.id })
        );
        const worker = this.#store.getCollaborationWorker(execution.value.workerId);
        return { tree: this.#tree(worker.goalId), worker };
      }
      if (!["idle", "completed", "failed"].includes(current.status)) {
        throw new StoreError("Only an idle or settled collaboration worker can be woken.");
      }
      const lease = await this.#capacity.acquire(current.goalId, current.id);
      let effectClaimed = false;
      let releasePartnerResources: (() => void) | undefined;
      try {
        const claim = this.#store.claimDeferredEffectOperation<{ readonly workerId: string }>(
          operation,
          (store) => {
            assertCurrent();
            const worker = store.getCollaborationWorker(input.workerId);
            assertWorkerRevision(worker, input.expectedRevision);
            const goal = store.getCollaborationGoal(worker.goalId);
            if (goal.leadSessionId !== input.callerLeadSessionId) {
              throw new AuthorizationError("Only the collaboration Goal lead Session can wake a worker.");
            }
            if (goal.status !== "active") {
              throw new StoreError("Only the active collaboration lead can wake a worker.");
            }
            if (worker.sessionId === undefined || worker.sessionGeneration !== input.expectedSessionGeneration) {
              throw new StoreError("The collaboration worker Session generation changed before wake.");
            }
            if (!worker.runtimeReleased || !["idle", "completed", "failed"].includes(worker.status)) {
              throw new StoreError("Only a released idle or settled collaboration worker can be woken.");
            }
            store.updateCollaborationWorkerState({
              workerId: worker.id,
              callerLeadSessionId: input.callerLeadSessionId,
              expectedRevision: worker.revision,
              expectedSessionGeneration: input.expectedSessionGeneration,
              status: worker.status === "completed" || worker.status === "failed" ? "idle" : worker.status,
              runtimeReleased: true,
              error: null,
              updatedAt: this.#now()
            });
          }
        );
        if (!claim.claimed) {
          const worker = this.#store.getCollaborationWorker(claim.value.workerId);
          if (!worker.runtimeReleased) this.#leases.set(worker.id, lease);
          else this.#capacity.release(lease.leaseId);
          return { tree: this.#tree(worker.goalId), worker };
        }
        effectClaimed = true;
        this.#leases.set(current.id, lease);
        const prepared = this.#store.getCollaborationWorker(current.id);
        if (prepared.sessionId === undefined) throw new StoreError("The collaboration worker has no Session.");
        assertCurrent();
        if (assignedPartner(this.#store, prepared.id)) {
          releasePartnerResources = this.partners?.prepareWorker(prepared.sessionId, prepared.id, assertCurrent);
        }
        await this.#sessionHost.resume(prepared.sessionId);
        assertCurrent();
        const resumedSession = this.#store.getSession(prepared.sessionId);
        const resumedBackend = this.#store.getBackend(resumedSession.descriptor.backendId);
        const claimedOperation = this.#store.getOperation(input.operationId);
        const execution = this.#store.completeDeferredEffectOperation(
          input.operationId,
          claimedOperation.bodyHash,
          (store) => {
            const worker = store.getCollaborationWorker(current.id);
            const updated = store.updateCollaborationWorkerState({
              workerId: worker.id,
              callerLeadSessionId: input.callerLeadSessionId,
              expectedRevision: worker.revision,
              expectedSessionGeneration: worker.sessionGeneration,
              refreshedSessionGeneration: resumedSession.descriptor.binding.generation,
              refreshedBackendInstanceGeneration: resumedBackend.descriptor.instanceGeneration,
              status: "idle",
              runtimeReleased: false,
              error: null,
              updatedAt: this.#now()
            });
            return { workerId: updated.id };
          }
        );
        const worker = this.#store.getCollaborationWorker(execution.value.workerId);
        this.#capacity.markIdle(lease.leaseId);
        return { tree: this.#tree(worker.goalId), worker };
      } catch (error) {
        if (!effectClaimed) {
          this.#capacity.release(lease.leaseId);
          throw error;
        }
        const worker = this.#markWorkerUnknown(input.workerId, "COLLABORATION_WORKER_WAKE_UNKNOWN", error);
        throw new CollaborationGoalManagerError(
          "COLLABORATION_WORKER_WAKE_UNKNOWN",
          worker.lastError?.message ?? "Worker wake outcome could not be confirmed."
        );
      } finally {
        releasePartnerResources?.();
      }
    });
  }

  async releaseWorker(input: {
    readonly operationId: string;
    readonly workerId: string;
    readonly callerLeadSessionId: string;
    readonly expectedRevision: bigint;
    readonly expectedSessionGeneration: number;
  }, assertCaller?: () => void): Promise<{ readonly tree: CollaborationGoalTreeView; readonly worker: CollaborationWorkerRecord }> {
    return this.#withLock(input.workerId, async () => this.#releaseWorkerLocked(input, assertCaller));
  }

  async stopWorker(input: {
    readonly operationId: string;
    readonly workerId: string;
    readonly callerLeadSessionId: string;
    readonly expectedRevision: bigint;
    readonly expectedSessionGeneration?: number;
  }, assertCaller?: () => void): Promise<{ readonly tree: CollaborationGoalTreeView; readonly worker: CollaborationWorkerRecord }> {
    return this.#withLock(input.workerId, async () => this.#stopWorkerLocked(input, assertCaller));
  }

  archiveWorker(input: {
    readonly operationId: string;
    readonly workerId: string;
    readonly callerLeadSessionId: string;
    readonly expectedRevision: bigint;
  }, assertCaller?: () => void): Promise<{ readonly tree: CollaborationGoalTreeView; readonly worker: CollaborationWorkerRecord }> {
    return this.#withLock(input.workerId, async () => {
      this.#assertOpen();
      assertCaller?.();
      const assertCurrent = (store: OperationalStore): boolean => {
        assertCaller?.();
        const worker = store.getCollaborationWorker(input.workerId);
        const goal = store.getCollaborationGoal(worker.goalId);
        if (goal.leadSessionId !== input.callerLeadSessionId) {
          throw new AuthorizationError("Only the collaboration lead can archive a worker.");
        }
        assertWorkerRevision(worker, input.expectedRevision);
        if (goal.status === "archived") {
          throw new StoreError("An archived collaboration Goal cannot archive another worker.");
        }
        const settledBeforeRelease = goal.status === "completed" && worker.status === "idle" && worker.runtimeReleased
          && worker.sessionId !== undefined && worker.sessionGeneration !== undefined
          && store.findLatestRunForSessionGeneration(worker.sessionId, worker.sessionGeneration)?.descriptor.state === "completed";
        if (!settledBeforeRelease && !["completed", "failed", "stopped", "archived"].includes(worker.status)) {
          throw new StoreError("Only a terminal collaboration worker can be archived.");
        }
        if (worker.sessionId === undefined) return false;
        if (activeRunsFor(store, worker.sessionId).length > 0 || store.listQueueItems({
          sessionId: worker.sessionId,
          states: ["accepted", "dispatching", "backend_accepted", "dispatch_unknown"]
        }).length > 0) {
          throw new StoreError("A collaboration worker with active work cannot be archived.");
        }
        if (!worker.runtimeReleased && store.getSession(worker.sessionId).descriptor.binding.generation !== worker.sessionGeneration) {
          throw new StoreError("The collaboration worker Session generation changed before archive.");
        }
        return settledBeforeRelease;
      };
      const claim = this.#store.claimDeferredEffectOperation<{ readonly workerId: string; readonly goalId: string }>({
        id: input.operationId,
        kind: "archive_collaboration_worker",
        body: { ...input, expectedRevision: input.expectedRevision.toString(10) }
      }, assertCurrent);
      if (!claim.claimed) {
        return { tree: this.#tree(claim.value.goalId), worker: this.#store.getCollaborationWorker(claim.value.workerId) };
      }
      const current = this.#store.getCollaborationWorker(input.workerId);
      let archived: { readonly workerId: string; readonly goalId: string };
      try {
        assertCaller?.();
        if (!current.runtimeReleased && current.sessionId !== undefined) {
          await this.#sessionHost.closeIfActive(current.sessionId);
          if (this.#sessionHost.isSessionActive(current.sessionId)) {
            throw new StoreError("The collaboration worker runtime is still active after closing.");
          }
        }
        archived = this.#store.completeDeferredEffectOperation(input.operationId, claim.operation.bodyHash, store => {
          const settledBeforeRelease = assertCurrent(store);
          const expectedRevision = settledBeforeRelease ? store.updateCollaborationWorkerState({
            workerId: input.workerId,
            callerLeadSessionId: input.callerLeadSessionId,
            expectedRevision: input.expectedRevision,
            status: "completed",
            updatedAt: this.#now()
          }).revision : input.expectedRevision;
          const worker = store.updateCollaborationWorkerState({
            workerId: input.workerId,
            callerLeadSessionId: input.callerLeadSessionId,
            expectedRevision,
            status: "archived",
            runtimeReleased: true,
            updatedAt: this.#now()
          });
          if (worker.sessionId !== undefined) {
            const session = store.getSession(worker.sessionId);
            if (!session.descriptor.archived) {
              store.updateSession(session.descriptor.id, { archived: true }, session.revision, this.#now());
            }
          }
          return { workerId: worker.id, goalId: worker.goalId };
        }).value;
      } catch (error) {
        this.#store.failEffectOperation(input.operationId, claim.operation.bodyHash, error);
        throw error;
      }
      const lease = this.#leases.get(archived.workerId);
      if (lease !== undefined) this.#capacity.release(lease.leaseId);
      this.#leases.delete(archived.workerId);
      return { tree: this.#tree(archived.goalId), worker: this.#store.getCollaborationWorker(archived.workerId) };
    });
  }

  async sendMessage(input: {
    readonly initialLeadInput?: ExtensionTaskSourceInput;
    readonly operationId: string;
    readonly goalId: string;
    readonly workerId: string;
    readonly callerLeadSessionId: string;
    readonly expectedWorkerRevision?: bigint;
    readonly expectedSessionGeneration: number;
    readonly message: string;
    readonly delivery?: "queue" | "steer";
    readonly assertCurrent?: () => void;
    readonly images?: CollaborationImageHandoff;
  }): Promise<{ readonly tree: CollaborationGoalTreeView; readonly dispatch: CollaborationDispatchRecord }> {
    return this.#withLock(input.workerId, async () => {
      input.assertCurrent?.();
      input.images?.assertCurrent();
      const worker = this.#store.getCollaborationWorker(input.workerId);
      const initialImages = input.operationId === serviceOperationId(worker.createOperationId, "initial-assignment")
        ? this.#store.readCollaborationInitialImages(worker.id) : undefined;
      const imageSelection = input.images?.digest ?? initialImages?.digest;
      const replay = this.#store.findCollaborationDispatchByOperation(input.operationId);
      if (replay !== undefined) {
        this.#assertDispatchReplay(replay, input, imageSelection);
        return { tree: this.#tree(replay.goalId), dispatch: replay };
      }
      if (input.expectedWorkerRevision !== undefined) assertWorkerRevision(worker, input.expectedWorkerRevision);
      if (worker.goalId !== input.goalId || worker.sessionId === undefined) {
        throw new StoreError("The collaboration worker is not bound to the selected Goal.");
      }
      const goal = this.#store.getCollaborationGoal(input.goalId);
      if (goal.leadSessionId !== input.callerLeadSessionId) {
        throw new AuthorizationError("Only the collaboration lead can send work to this worker.");
      }
      if (goal.status !== "active") throw new InvalidStateTransitionError("collaboration Goal dispatch", goal.status, "active");
      if (worker.runtimeReleased) throw new StoreError("Wake the collaboration worker before sending work.");
      const sessionId = worker.sessionId;
      if (input.delivery === "steer" || imageSelection) this.#activeWorkerLead(worker, sessionId);
      this.#sessionHost.assertGroupWorkerCurrent?.(sessionId);
      this.#assertWorkerAdmission?.(input.callerLeadSessionId);
      const session = this.#store.getSession(sessionId).descriptor;
      this.#assertPluginWorkerPlan(this.#store, input.callerLeadSessionId, { ...worker, existingWorkerId: worker.id, route: session });
      if (imageSelection && (session.remoteWorkspace || this.#store.getTarget(session.targetId).descriptor.remoteWorkspace)) {
        throw new AuthorizationError("Images require an original local Worker project.");
      }
      const staged = input.images ? await input.images.stage() : undefined;
      try {
        input.assertCurrent?.();
        const prompt = servicePrompt(input.message, staged?.images ?? initialImages?.images);
        const execution = this.#sessionHost.enqueueServiceInput({
          operationId: input.operationId,
          sessionId,
          prompt,
          ...(input.delivery === "steer" && { assignmentWorkerId: worker.id }),
          ...(imageSelection && { collaborationImageSelection: imageSelection }),
          source: "system",
          originSessionId: input.callerLeadSessionId,
          taskMessageOrigin: { senderSessionId: input.callerLeadSessionId, senderSessionTitle: this.#store.getSession(input.callerLeadSessionId).descriptor.title },
          onAdmitted: (store, result) => {
            input.assertCurrent?.();
            input.images?.assertCurrent();
            this.#assertWorkerAdmission?.(input.callerLeadSessionId);
            const currentWorker = store.getCollaborationWorker(worker.id);
            if (imageSelection) this.#activeWorkerLead(currentWorker, sessionId);
            this.#assertPluginWorkerPlan(store, input.callerLeadSessionId, { ...currentWorker, existingWorkerId: worker.id, route: store.getSession(sessionId).descriptor });
            if (initialImages) store.adoptCollaborationInitialImages(worker.id, sessionId, result.runId);
            else for (const { blob } of prompt.images) store.adoptSessionArtifact({ blob, sessionId, runId: result.runId });
            const dispatch = store.createCollaborationDispatch({
              goalId: input.goalId,
              workerId: input.workerId,
              callerLeadSessionId: input.callerLeadSessionId,
              expectedWorkerRevision: input.expectedWorkerRevision ?? currentWorker.revision,
              expectedSessionGeneration: input.expectedSessionGeneration,
              operationId: input.operationId,
              message: input.message,
              createdAt: this.#now()
            });
            store.bindCollaborationDispatchQueue({
              dispatchId: dispatch.id,
              expectedRevision: dispatch.revision,
              queueItemId: result.queueItemId,
              updatedAt: this.#now()
            });
            if (input.initialLeadInput && input.operationId === serviceOperationId(worker.createOperationId, "initial-assignment")) {
              this.#pluginFollowUps?.().noteWorkerFollowUp(store, input.initialLeadInput, dispatch.id);
            }
          }
        });
        const dispatch = this.#store.findCollaborationDispatchByOperation(input.operationId);
        if (dispatch === undefined) {
          throw new CollaborationGoalManagerError(
            "COLLABORATION_WORKER_ROUTE_UNAVAILABLE",
            `Queue admission ${execution.value.queueItemId} has no collaboration dispatch binding.`
          );
        }
        const lease = this.#leases.get(worker.id);
        if (lease !== undefined) this.#capacity.markActive(lease.leaseId);
        return { tree: this.#tree(dispatch.goalId), dispatch };
      } finally {
        staged?.release();
      }
    });
  }

  assignmentDelivery(dispatch: CollaborationDispatchRecord, assertCaller?: () => void) {
    const worker = this.#store.getCollaborationWorker(dispatch.workerId);
    if (!worker.sessionId || !dispatch.queueItemId) throw new StoreError("The Worker assignment receipt is unavailable.");
    const sessionId = worker.sessionId, queueItemId = dispatch.queueItemId;
    return collaborationInputDelivery(this.#store, queueItemId, () => {
      assertCaller?.();
      const current = this.#store.getCollaborationWorker(worker.id);
      const goal = this.#activeWorkerLead(current, sessionId);
      if (goal.leadSessionId !== dispatch.callerLeadSessionId || this.#store.findCollaborationDispatchByQueueItem(queueItemId)?.id !== dispatch.id)
        throw new AuthorizationError("The Lead cannot read this Worker assignment.");
    }, this.#sessionHost.currentQueueDrain?.(sessionId));
  }

  /** Persist the replacement as the next collaboration Queue item before asking
   * the Backend to stop the unfinished turn. A failed/unsupported abort never
   * drops the replacement and is reported explicitly to the caller. */
  async interruptWorker(input: {
    readonly operationId: string;
    readonly goalId: string;
    readonly workerId: string;
    readonly callerLeadSessionId: string;
    readonly expectedWorkerRevision: bigint;
    readonly expectedSessionGeneration: number;
    readonly message: string;
  }, assertCaller?: () => void): Promise<{
    readonly tree: CollaborationGoalTreeView;
    readonly dispatch: CollaborationDispatchRecord;
    readonly stopOutcome: CollaborationInterruptStopOutcome;
  }> {
    return this.#withLock(input.workerId, async () => {
      assertCaller?.();
      const receiptKey = "collaboration.interrupt:" + input.operationId;
      const replay = this.#store.findCollaborationDispatchByOperation(input.operationId);
      if (replay !== undefined) {
        this.#assertDispatchReplay(replay, input);
        const stopOutcome = this.#store.findSetting<CollaborationInterruptStopOutcome>("service", input.workerId, receiptKey)?.value ?? "already_queued";
        return { tree: this.#tree(replay.goalId), dispatch: replay, stopOutcome };
      }
      const worker = this.#store.getCollaborationWorker(input.workerId);
      assertWorkerRevision(worker, input.expectedWorkerRevision);
      if (worker.goalId !== input.goalId || worker.sessionId === undefined) {
        throw new StoreError("The collaboration worker is not bound to the selected Goal.");
      }
      if (worker.runtimeReleased || ["provisioning", "stopping", "stopped", "archived"].includes(worker.status)) {
        throw new StoreError("The collaboration worker cannot be interrupted in its current state.");
      }
      if (worker.sessionGeneration !== input.expectedSessionGeneration) {
        throw new StoreError("The collaboration worker Session generation changed before interrupt.");
      }
      const goal = this.#store.getCollaborationGoal(worker.goalId);
      if (goal.leadSessionId !== input.callerLeadSessionId) {
        throw new AuthorizationError("Only the collaboration Goal lead Session can interrupt a worker.");
      }
      if (goal.status !== "active") {
        throw new StoreError("Only the active collaboration lead can interrupt a worker.");
      }
      this.#sessionHost.assertGroupWorkerCurrent?.(worker.sessionId);
      this.#assertWorkerAdmission?.(input.callerLeadSessionId);
      this.#assertPluginWorkerPlan(this.#store, input.callerLeadSessionId, {
        ...worker,
        existingWorkerId: worker.id,
        route: this.#store.getSession(worker.sessionId).descriptor
      });
      const assigned = this.#store.listCollaborationDispatches({
        workerId: worker.id,
        statuses: ["queued"]
      }).flatMap((dispatch) => {
        if (dispatch.queueItemId === undefined || dispatch.callerLeadSessionId !== input.callerLeadSessionId) return [];
        const queueItem = this.#store.getQueueItem(dispatch.queueItemId);
        return queueItem.sessionId === worker.sessionId ? [{ dispatch, queueItem }] : [];
      });
      const pending = assigned.filter(({ queueItem }) => queueItem.state === "accepted");
      const active = assigned.filter(({ queueItem }) => {
        if (!["dispatching", "backend_accepted"].includes(queueItem.state) || !queueItem.attemptId) return false;
        const run = this.#store.getRun(queueItem.runId).descriptor;
        return run.source === "system" && run.activeAttemptId === queueItem.attemptId && !run.parentRunId;
      });
      const admittedWorker = worker;
      const execution = this.#sessionHost.enqueueServiceInput({
        operationId: input.operationId,
        sessionId: worker.sessionId,
        prompt: servicePrompt(input.message),
        source: "system",
        originSessionId: input.callerLeadSessionId,
        taskMessageOrigin: { senderSessionId: input.callerLeadSessionId, senderSessionTitle: this.#store.getSession(input.callerLeadSessionId).descriptor.title },
        onAdmitted: (store, result) => {
          assertCaller?.();
          this.#assertWorkerAdmission?.(input.callerLeadSessionId);
          const currentWorker = store.getCollaborationWorker(admittedWorker.id);
          this.#assertPluginWorkerPlan(store, input.callerLeadSessionId, {
            ...currentWorker,
            existingWorkerId: admittedWorker.id,
            route: store.getSession(admittedWorker.sessionId!).descriptor
          });
          const replacement = store.createCollaborationDispatch({
            goalId: input.goalId,
            workerId: input.workerId,
            callerLeadSessionId: input.callerLeadSessionId,
            expectedWorkerRevision: admittedWorker.revision,
            expectedSessionGeneration: input.expectedSessionGeneration,
            operationId: input.operationId,
            message: input.message,
            createdAt: this.#now()
          });
          store.bindCollaborationDispatchQueue({
            dispatchId: replacement.id,
            expectedRevision: replacement.revision,
            queueItemId: result.queueItemId,
            updatedAt: this.#now()
          });
          store.setSetting("service", input.workerId, receiptKey, active.length === 0 ? "not_running" : "unconfirmed");
          for (const prior of pending) {
            const currentDispatch = store.getCollaborationDispatch(prior.dispatch.id);
            const currentQueue = store.getQueueItem(prior.queueItem.id);
            if (currentDispatch.status !== "queued" || currentQueue.state !== "accepted") continue;
            store.cancelCollaborationDispatch({
              dispatchId: currentDispatch.id,
              callerLeadSessionId: input.callerLeadSessionId,
              expectedDispatchRevision: currentDispatch.revision,
              expectedQueueRevision: currentQueue.revision,
              traceId: `collaboration:interrupt:${input.operationId}`,
              updatedAt: this.#now()
            });
          }
        }
      });
      const dispatch = this.#store.findCollaborationDispatchByOperation(input.operationId);
      if (dispatch === undefined) {
        throw new CollaborationGoalManagerError(
          "COLLABORATION_WORKER_ROUTE_UNAVAILABLE",
          `Queue admission ${execution.value.queueItemId} has no collaboration dispatch binding.`
        );
      }
      let stopOutcome: CollaborationInterruptStopOutcome = active.length === 0 ? "not_running" : "stopped";
      for (const { dispatch: originalDispatch, queueItem: target } of active) {
        try {
          const assertAttempt = () => {
            assertCaller?.();
            this.#assertWorkerAdmission?.(input.callerLeadSessionId);
            const currentWorker = this.#store.getCollaborationWorker(worker.id);
            const currentGoal = this.#store.getCollaborationGoal(goal.id);
            const lead = this.#store.getSession(input.callerLeadSessionId).descriptor;
            const queue = this.#store.getQueueItem(target.id), run = this.#store.getRun(target.runId).descriptor;
            if (currentGoal.status !== "active" || currentGoal.leadSessionId !== lead.id || currentGoal.sessionGeneration !== lead.binding.generation
              || currentWorker.sessionId !== worker.sessionId || currentWorker.sessionGeneration !== input.expectedSessionGeneration
              || this.#store.findCollaborationDispatchByQueueItem(target.id)?.id !== originalDispatch.id
              || queue.attemptId !== target.attemptId || run.activeAttemptId !== target.attemptId
              || !["dispatching", "backend_accepted"].includes(queue.state)) throw new StoreError("The original collaboration Attempt changed.");
            this.#sessionHost.assertGroupWorkerCurrent?.(queue.sessionId);
          };
          assertAttempt();
          await this.#sessionHost.abort(worker.sessionId, target.runId, assertAttempt);
          const run = this.#store.getRun(target.runId).descriptor;
          if (stopOutcome !== "unconfirmed" && (run.state !== "aborted" || run.activeAttemptId !== target.attemptId)) stopOutcome = "requested";
        } catch {
          stopOutcome = "unconfirmed";
        }
      }
      this.#store.setSetting("service", input.workerId, receiptKey, stopOutcome);
      assertCaller?.();
      const lease = this.#leases.get(worker.id);
      if (lease !== undefined) this.#capacity.markActive(lease.leaseId);
      return { tree: this.#tree(dispatch.goalId), dispatch, stopOutcome };
    });
  }

  #leadQueueTarget(goalId: string, leadId: string, workerRef?: string) {
    this.#assertOpen();
    const goal = this.#store.getCollaborationGoal(goalId);
    if (goal.status !== "active" || goal.leadSessionId !== leadId) throw new AuthorizationError("Only the active Lead can inspect this queue.");
    const lead = this.#store.getSession(leadId).descriptor, target = this.#store.getTarget(lead.targetId);
    if (lead.archived || lead.deletedAt !== undefined || !target.descriptor.trusted || isTargetDeleted(target)
      || !this.ownsRuntimeRoute(lead) || lead.targetId !== goal.targetId || lead.backendId !== goal.backendId
      || lead.binding.generation !== goal.sessionGeneration || this.#store.getBackend(lead.backendId).descriptor.instanceGeneration !== goal.backendInstanceGeneration) {
      throw new AuthorizationError("The original Lead route has changed.");
    }
    this.#assertWorkerAdmission?.(leadId);
    if (!workerRef) return { sessionId: leadId, worker: undefined };
    const worker = this.#store.findCollaborationWorker(workerRef) ?? this.#store.findCollaborationWorkerBySession(workerRef);
    if (!worker?.sessionId || worker.goalId !== goalId) throw new AuthorizationError("The original Worker queue is unavailable.");
    this.#activeWorkerLead(worker, worker.sessionId);
    return { sessionId: worker.sessionId, worker };
  }

  #leadQueueMessage(item: QueueItemRecord, goalId: string, leadId: string, worker?: CollaborationWorkerRecord) {
    if (worker) {
      const dispatch = this.#store.readQueuedAssignment(item);
      if (dispatch?.goalId === goalId && dispatch.workerId === worker.id && dispatch.callerLeadSessionId === leadId) {
        return { source: "lead" as const, content: dispatch.message };
      }
    } else {
      const origin = this.#store.readQueuedReportOrigin(item.id);
      if (origin?.goalId === goalId && origin.leadSessionId === leadId) {
        const operation = this.#store.getOperation(item.operationId).body as { pairedWorkerReport?: unknown };
        const sender = this.#store.findCollaborationWorker(origin.workerId);
        if (operation.pairedWorkerReport !== undefined ? pairedReportStillAuthorized(this.#store, origin, operation.pairedWorkerReport)
          : sender?.sessionId === origin.workerSessionId && sender.goalId === goalId) return { source: "worker" as const, content: origin.body };
      }
    }
    const source = this.#sessionHost.collaborationQueueAuthor?.(item);
    return source && { source, content: item.body.text };
  }

  leadQueueStatus(goalId: string, leadId: string, workerRef: string | undefined, fromPosition: number) {
    const { sessionId, worker } = this.#leadQueueTarget(goalId, leadId, workerRef);
    const filter = { sessionId, states: ["accepted", "dispatching", "dispatch_unknown"] as const };
    const count = this.#store.countQueueItems(filter);
    const page = this.#store.listQueueItems({ ...filter, offset: fromPosition, limit: 50 });
    const queue = [];
    let bytes = 0, position = Math.min(fromPosition, count);
    for (const item of page) {
      const message = this.#leadQueueMessage(item, goalId, leadId, worker);
      if (message) {
        const entry = { queued_message_id: item.id, position, source: message.source, content: redactSecrets(message.content).slice(0, 32_000),
          consuming: item.state !== "accepted", held: !!item.held };
        const size = Buffer.byteLength(JSON.stringify(entry));
        if (queue.length && bytes + size > 48_000) break;
        bytes += size;
        queue.push(entry);
      }
      position++;
    }
    const control = this.#store.getQueueControl(sessionId);
    const working = this.#store.listRuns({ sessionId, states: ["running", "waiting", "retrying", "dispatch_unknown"], limit: 1 }).length > 0;
    return { worker_id: worker?.id ?? null, worker_session_id: sessionId, status: worker?.status ?? "lead", is_working: working,
      will_queue: working || control.paused || control.interactionLocked || count > 0, queue_paused: control.paused,
      queue_held: this.#store.countQueueItems({ sessionId, states: ["accepted"], held: true }) > 0,
      queued_count: count, queue, next_position: position < count ? position : null };
  }

  #ownedWaitingMessage(input: LeadQueueSelection, sessionId: string, worker?: CollaborationWorkerRecord) {
    const item = this.#store.getQueueItem(input.queueItemId);
    const message = item.sessionId === sessionId && this.#leadQueueMessage(item, input.goalId, input.leadId, worker);
    if (!message || (message.source !== "lead" && message.source !== "worker")) throw new AuthorizationError("Only an original collaboration message can be changed.");
    if (item.state !== "accepted" || this.#store.findQueueItemByRunId(sessionId, item.runId)?.id !== item.id) throw new StoreError("This message is no longer waiting.");
    return item;
  }

  moveLeadQueueMessage(input: LeadQueueSelection & { position: number }) {
    const { sessionId, worker } = this.#leadQueueTarget(input.goalId, input.leadId, input.workerRef);
    const { operationId, ...body } = input;
    return this.#store.runOperation({ id: operationId, kind: "move_collaboration_queue_item", body }, store => {
      const item = this.#ownedWaitingMessage(input, sessionId, worker);
      const position = store.reorderPendingQueueItem({ queueItemId: item.id, expectedRevision: item.revision,
        traceId: operationId, placement: { pendingPosition: input.position } });
      return { worker_id: worker?.id ?? null, queued_message_id: item.id, position };
    }).value;
  }

  holdLeadQueueMessage(input: LeadQueueSelection, assertCaller: () => void) {
    assertCaller();
    const { sessionId, worker } = this.#leadQueueTarget(input.goalId, input.leadId, input.workerRef);
    const { operationId, ...body } = input;
    const receipt = this.#store.runOperation({ id: operationId, kind: "hold_collaboration_queue_item", body }, store => {
      assertCaller();
      const item = this.#ownedWaitingMessage(input, sessionId, worker);
      if (!worker && !store.currentCollaborationReport(item, (origin, source) => pairedReportStillAuthorized(store, origin, source))) {
        throw new AuthorizationError("The original report binding is no longer current.");
      }
      store.setQueueItemHold({ queueItemId: item.id, held: true, expectedRevision: item.revision, traceId: operationId });
      return { worker_id: worker?.id ?? null, queued_message_id: item.id };
    });
    if (!receipt.replayed) this.#sessionHost.requestQueueDrain?.(sessionId);
    return receipt.value;
  }

  releaseLeadQueueHold(input: { operationId: string; leadId: string; goalId: string; queueItemId?: string }, assertCaller: () => void) {
    assertCaller();
    const { sessionId } = this.#leadQueueTarget(input.goalId, input.leadId, undefined);
    const { operationId, ...body } = input;
    const receipt = this.#store.runOperation({ id: operationId, kind: "release_collaboration_queue_hold", body }, store => {
      assertCaller();
      const release = (item: QueueItemRecord) => {
        if (item.sessionId !== sessionId || item.state !== "accepted"
          || !store.currentCollaborationReport(item, (origin, source) => pairedReportStillAuthorized(store, origin, source))) {
          if (input.queueItemId) throw new AuthorizationError("Only a report in the original Lead queue may be released.");
          return;
        }
        if (item.held) store.setQueueItemHold({ queueItemId: item.id, held: false, expectedRevision: item.revision, traceId: operationId });
      };
      if (input.queueItemId) release(store.getQueueItem(input.queueItemId));
      else listAllQueueItems(store, { sessionId, states: ["accepted"], held: true }).forEach(release);
      return { released: true };
    });
    if (!receipt.replayed) this.#sessionHost.requestQueueDrain?.(sessionId);
    return receipt.value;
  }

  async steerLeadQueueMessage(input: LeadQueueSelection, assertCaller: () => void) {
    const { sessionId, worker } = this.#leadQueueTarget(input.goalId, input.leadId, input.workerRef);
    const { operationId, ...body } = input;
    const receipt = { queued_message_id: input.queueItemId, worker_id: worker?.id ?? null };
    const admission = this.#store.runOperation<{ queueItemId: string; selectedBodyHash?: string; reason?: string }>(
      { id: operationId, kind: "steer_collaboration_queue_item", body }, store => {
        assertCaller();
        const item = this.#ownedWaitingMessage(input, sessionId, worker);
        if (item.held) throw new StoreError("Release the queued input before steering it.");
        if (item.disposition !== "prompt" || item.body.nativeSteerTarget) throw new StoreError("This input is already being delivered.");
        if (!worker && !store.currentCollaborationReport(item, (origin, source) => pairedReportStillAuthorized(store, origin, source))) {
          throw new AuthorizationError("The original report binding is no longer current.");
        }
        if (item.editLocked) return { queueItemId: item.id, reason: "INPUT_BOUNDARY_BUSY" };
        const choice = this.#sessionHost.captureCollaborationSteer?.(sessionId, worker?.id);
        if (!choice || "reason" in choice) return { queueItemId: item.id, reason: choice?.reason ?? "STEER_UNSUPPORTED" };
        const updated = store.editCollaborationQueueBody(item, { ...item.body, disposition: "steer",
          nativeSteerTarget: { ...choice.target, queueSelectionOperationId: operationId } }, operationId);
        return { queueItemId: item.id, selectedBodyHash: updated.bodyHash };
      });
    if (admission.value.reason) return { ...receipt, delivery: "queued", reason: admission.value.reason };
    await this.#sessionHost.dispatchSelectedCollaborationSteer?.(operationId);
    assertCaller();
    this.#leadQueueTarget(input.goalId, input.leadId, input.workerRef);
    const settled = this.#store.findSetting<{ delivery: string; reason?: string }>("service", sessionId, "queued-steer-result:" + operationId);
    if (settled) return { ...receipt, ...settled.value };
    const item = this.#store.selectedCollaborationSteer(operationId);
    if (!item) return { ...receipt, delivery: "queued", reason: "INPUT_BOUNDARY_BUSY" };
    if (item.state === "dispatch_unknown" || item.error?.stateMayHaveChanged) return { ...receipt, delivery: "dispatch_unknown", reason: "STEER_UNCERTAIN" };
    if (item.backendAcceptedAt !== undefined) return { ...receipt, delivery: "steered" };
    if (item.state === "cancelled" || item.state === "failed") return { ...receipt, delivery: item.state };
    return { ...receipt, delivery: "steer_requested" };
  }

  /** Resolve the Lead from this live Worker binding without opening either native Session. */
  leadForWorkerRead(workerId: string, workerSessionId: string) {
    this.#assertOpen();
    const goal = this.#activeWorkerLead(this.#store.getCollaborationWorker(workerId), workerSessionId);
    return { sessionId: goal.leadSessionId, generation: goal.sessionGeneration, active: this.#sessionHost.isSessionActive(goal.leadSessionId) };
  }

  #activeWorkerLead(worker: CollaborationWorkerRecord, workerSessionId: string) {
    if (worker.sessionId !== workerSessionId || worker.runtimeReleased || worker.status === "archived"
      || worker.status === "stopping" || worker.status === "stopped") {
      throw new AuthorizationError("The Worker no longer has an active Lead binding.");
    }
    const goal = this.#store.getCollaborationGoal(worker.goalId);
    if (goal.status !== "active") throw new AuthorizationError("The collaboration Goal is no longer active.");
    for (const [binding, sessionId] of [[worker, workerSessionId], [goal, goal.leadSessionId]] as const) {
      const session = this.#store.getSession(sessionId).descriptor;
      const target = this.#store.getTarget(session.targetId);
      if (session.archived || session.deletedAt !== undefined || !target.descriptor.trusted || isTargetDeleted(target)
        || !this.ownsRuntimeRoute(session) || session.backendId !== binding.backendId
        || session.targetId !== binding.targetId || session.binding.generation !== binding.sessionGeneration
        || this.#store.getBackend(binding.backendId).descriptor.instanceGeneration !== binding.backendInstanceGeneration) {
        throw new AuthorizationError("The Worker or Lead route is no longer authorized.");
      }
    }
    this.#assertWorkerAdmission?.(goal.leadSessionId);
    return goal;
  }

  sendWorkerReport(input: {
    readonly operationId: string;
    readonly workerId: string;
    readonly callerWorkerSessionId: string;
    readonly expectedWorkerRevision: bigint;
    readonly expectedWorkerSessionGeneration: number;
    readonly message: string;
    readonly sourceDispatchId?: string;
    readonly delivery?: "queue" | "steer";
  }): EnqueueResult {
    this.#assertOpen();
    const worker = this.#store.getCollaborationWorker(input.workerId);
    if (worker.sessionId !== input.callerWorkerSessionId) {
      throw new AuthorizationError("The collaboration report caller is not the selected worker Session.");
    }
    assertWorkerRevision(worker, input.expectedWorkerRevision);
    if (worker.sessionGeneration !== input.expectedWorkerSessionGeneration) {
      throw new StoreError("The collaboration worker Session generation changed before reporting.");
    }
    const goal = this.#activeWorkerLead(worker, input.callerWorkerSessionId);
    const followUp = input.sourceDispatchId
      ? this.#pluginFollowUps?.().workerFollowUp(input.sourceDispatchId, goal.leadSessionId, worker.id) : undefined;
    const execution = this.#sessionHost.enqueueServiceInput({
      operationId: input.operationId,
      sessionId: goal.leadSessionId,
      prompt: servicePrompt(`[From ${worker.label}]\n${followUp?.note ?? ""}${input.message}`),
      source: "system",
      originSessionId: worker.sessionId,
      collaborationReportOrigin: { goalId: goal.id, workerId: worker.id, leadSessionId: goal.leadSessionId,
        workerSessionId: worker.sessionId, workerLabel: worker.label, body: input.message },
      ...(input.delivery === "steer" && { workerReportDelivery: "steer" }),
      onAdmitted: (store, receipt) => {
        const current = store.getCollaborationWorker(worker.id);
        const currentGoal = this.#activeWorkerLead(current, input.callerWorkerSessionId);
        assertWorkerRevision(current, input.expectedWorkerRevision);
        if (currentGoal.id !== goal.id || currentGoal.leadSessionId !== goal.leadSessionId) {
          throw new AuthorizationError("The collaboration report authority changed before Queue admission.");
        }
        if (current.sessionGeneration !== input.expectedWorkerSessionGeneration) {
          throw new StoreError("The collaboration report state changed before Queue admission.");
        }
        if (input.sourceDispatchId) {
          const dispatch = store.getCollaborationDispatch(input.sourceDispatchId);
          if (dispatch.workerId !== worker.id || dispatch.goalId !== goal.id || dispatch.callerLeadSessionId !== goal.leadSessionId) {
            throw new AuthorizationError("The report belongs to another assignment.");
          }
        }
        store.recordWorkerReportDispatch(receipt.queueItemId, input.sourceDispatchId ?? null);
        if (input.sourceDispatchId) this.#pluginFollowUps?.().admitWorkerFollowUp(store, input.sourceDispatchId, receipt, worker.id, followUp?.runId);
      }
    });
    return execution.value;
  }

  async workerReportDelivery(workerId: string, workerSessionId: string, queueItemId: string) {
    const goal = this.#activeWorkerLead(this.#store.getCollaborationWorker(workerId), workerSessionId);
    const original = this.#store.getQueueItem(queueItemId);
    const origin = this.#store.readQueuedReportOrigin(queueItemId);
    if (original.sessionId !== goal.leadSessionId || origin?.workerId !== workerId || origin.workerSessionId !== workerSessionId) {
      throw new AuthorizationError("The Worker cannot read this report receipt.");
    }
    return collaborationInputDelivery(this.#store, queueItemId, () => {
      this.#activeWorkerLead(this.#store.getCollaborationWorker(workerId), workerSessionId);
    }, this.#sessionHost.currentQueueDrain?.(goal.leadSessionId));
  }

  editDispatch(input: {
    readonly operationId: string;
    readonly dispatchId: string;
    readonly callerLeadSessionId: string;
    readonly expectedDispatchRevision: bigint;
    readonly expectedQueueRevision: bigint;
    readonly message: string;
  }): { readonly tree: CollaborationGoalTreeView; readonly dispatch: CollaborationDispatchRecord } {
    const execution = this.#store.runOperation(
      {
        id: input.operationId,
        kind: "edit_collaboration_dispatch",
        body: queueMutationBody(input)
      },
      (store) => {
        const dispatch = store.editCollaborationDispatch({
          ...input,
          traceId: `collaboration:${input.operationId}`,
          updatedAt: this.#now()
        });
        return { dispatchId: dispatch.id, goalId: dispatch.goalId };
      }
    );
    const dispatch = this.#store.getCollaborationDispatch(execution.value.dispatchId);
    return { tree: this.#tree(execution.value.goalId), dispatch };
  }

  cancelDispatch(input: {
    readonly operationId: string;
    readonly dispatchId: string;
    readonly callerLeadSessionId: string;
    readonly expectedDispatchRevision: bigint;
    readonly expectedQueueRevision: bigint;
  }): { readonly tree: CollaborationGoalTreeView; readonly dispatch: CollaborationDispatchRecord } {
    const execution = this.#store.runOperation(
      {
        id: input.operationId,
        kind: "cancel_collaboration_dispatch",
        body: queueMutationBody(input)
      },
      (store) => {
        const dispatch = store.cancelCollaborationDispatch({
          ...input,
          traceId: `collaboration:${input.operationId}`,
          updatedAt: this.#now()
        });
        return { dispatchId: dispatch.id, goalId: dispatch.goalId, workerId: dispatch.workerId };
      }
    );
    this.#reconcileWorker(execution.value.workerId);
    const dispatch = this.#store.getCollaborationDispatch(execution.value.dispatchId);
    return { tree: this.#tree(execution.value.goalId), dispatch };
  }

  mergeDispatches(input: {
    readonly operationId: string;
    readonly goalId: string;
    readonly workerId: string;
    readonly callerLeadSessionId: string;
    readonly dispatches: MergeCollaborationDispatchesInput["dispatches"];
  }): { readonly tree: CollaborationGoalTreeView; readonly dispatches: readonly CollaborationDispatchRecord[] } {
    const execution = this.#store.runOperation(
      {
        id: input.operationId,
        kind: "merge_collaboration_dispatches",
        body: {
          ...input,
          dispatches: input.dispatches.map((item) => ({
            dispatchId: item.dispatchId,
            expectedDispatchRevision: item.expectedDispatchRevision.toString(10),
            expectedQueueRevision: item.expectedQueueRevision.toString(10)
          }))
        }
      },
      (store) => ({
        goalId: input.goalId,
        dispatchIds: store.mergeCollaborationDispatches({
          goalId: input.goalId,
          workerId: input.workerId,
          callerLeadSessionId: input.callerLeadSessionId,
          dispatches: input.dispatches,
          traceId: `collaboration:${input.operationId}`,
          updatedAt: this.#now()
        }).map((dispatch) => dispatch.id)
      })
    );
    return {
      tree: this.#tree(execution.value.goalId),
      dispatches: execution.value.dispatchIds.map((id) => this.#store.getCollaborationDispatch(id))
    };
  }

  async #retireGoalWorkers(
    input: {
      readonly operationId: string;
      readonly goalId: string;
      readonly callerLeadSessionId: string;
      readonly signal?: AbortSignal;
    },
    stopBeforeArchive: boolean,
    assertCaller?: () => void
  ): Promise<void> {
    for (const candidate of this.#store.listCollaborationWorkers({
      goalId: input.goalId,
      includeArchived: true
    })) {
      input.signal?.throwIfAborted();
      assertCaller?.();
      let worker = this.#store.getCollaborationWorker(candidate.id);
      if (worker.status === "archived") continue;
      if (stopBeforeArchive && worker.status !== "stopped") {
        worker = await this.#withLock(worker.id, async () => {
          const latest = this.#store.getCollaborationWorker(worker.id);
          if (latest.status === "archived" || latest.status === "stopped") return latest;
          return (await this.#stopWorkerLocked({
            operationId: serviceOperationId(`${input.operationId}:${latest.id}`, "goal-stop-worker"),
            workerId: latest.id,
            callerLeadSessionId: input.callerLeadSessionId,
            expectedRevision: latest.revision,
            ...(latest.sessionGeneration === undefined
              ? {}
              : { expectedSessionGeneration: latest.sessionGeneration })
          }, assertCaller)).worker;
        });
      } else if (!stopBeforeArchive && !worker.runtimeReleased) {
        worker = await this.#withLock(worker.id, async () => {
          const latest = this.#store.getCollaborationWorker(worker.id);
          if (latest.runtimeReleased) return latest;
          if (latest.sessionGeneration === undefined || !["idle", "completed", "failed"].includes(latest.status)) {
            throw new StoreError("A collaboration Goal can archive only after every worker is terminal or idle.");
          }
          return (await this.#releaseWorkerLocked({
            operationId: serviceOperationId(`${input.operationId}:${latest.id}`, "goal-release-worker"),
            workerId: latest.id,
            callerLeadSessionId: input.callerLeadSessionId,
            expectedRevision: latest.revision,
            expectedSessionGeneration: latest.sessionGeneration
          }, assertCaller)).worker;
        });
      }
      input.signal?.throwIfAborted();
      assertCaller?.();
      if (worker.status !== "archived") {
        await this.archiveWorker({
          operationId: serviceOperationId(`${input.operationId}:${worker.id}`, "goal-archive-worker"),
          workerId: worker.id,
          callerLeadSessionId: input.callerLeadSessionId,
          expectedRevision: worker.revision
        }, assertCaller);
      }
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const timer of this.#modelComputerRetries.values()) clearTimeout(timer);
    this.#modelComputerRetries.clear();
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    await Promise.allSettled([...this.#locks.values()]);
    this.#locks.clear();
    await this.#capacity.close();
    this.#leases.clear();
  }

  async #resumeProvisioning(workerId: string, recovering: boolean, assertCaller?: () => void): Promise<CollaborationWorkerRecord> {
    assertCaller?.();
    let worker = this.#store.getCollaborationWorker(workerId);
    if (worker.status !== "provisioning") return worker;
    const goal = this.#store.getCollaborationGoal(worker.goalId);
    const sessionOperationId = collaborationWorkerSessionOperationId(worker.createOperationId);
    const sessionOperation = this.#store.findOperation<{ readonly sessionId: string }>(sessionOperationId);
    if (sessionOperation?.status === "started" || (sessionOperation?.status === "failed" && interruptedEffect(sessionOperation.error))) {
      worker = this.#markWorkerUnknown(worker.id, "COLLABORATION_WORKER_CREATE_UNKNOWN",
        new Error("Worker Session creation was interrupted before its outcome was confirmed."));
      if (!recovering) throw new CollaborationGoalManagerError(
        "COLLABORATION_WORKER_CREATE_UNKNOWN",
        worker.lastError?.message ?? "Worker Session creation is uncertain."
      );
      return worker;
    }
    if (sessionOperation?.status === "failed") {
      worker = this.#markWorkerFailed(worker.id, sessionOperation.error);
      if (!recovering) throw new OperationPreviouslyFailedError(worker.createOperationId, sessionOperation.error);
      return worker;
    }
    let releasePartnerResources: (() => void) | undefined;
    try {
      const workspace = this.#store.findSetting<WorkerWorkspacePlan>("service", workerId, WORKER_WORKSPACE_PLAN_KEY)?.value;
      const operation = this.#store.getOperation(worker.createOperationId);
      if (operation.status === "failed") throw new OperationPreviouslyFailedError(operation.id, operation.error);
      const selection = assignedPartner(this.#store, workerId);
      if (isRecord(operation.body) && operation.body["partner"] && !selection) throw new StoreError("The Worker Partner reservation is missing.");
      const partner = selection && this.#capturePartner(selection, goal.leadSessionId, worker.targetId);
      const inheritedGroup = worker.providerId === undefined ? partner?.capabilities.modelChain[0]?.taskModelGroupId : undefined;
      const taskModelGroupId = isRecord(operation.body) && typeof operation.body["taskModelGroupId"] === "string"
        ? operation.body["taskModelGroupId"] : inheritedGroup;
      const plugin = isExtensionTaskControlled(this.#store, goal.leadSessionId);
      const pluginModel = plugin && sessionOperation?.status !== "completed"
        ? await this.#pluginFollowUps?.().prepareWorkerModel(goal.leadSessionId, worker.label, this.#store.readCollaborationInitialImages(workerId) !== undefined)
        : undefined;
      const assertScope = () => {
        assertCaller?.();
        pluginModel?.check();
        this.#assertWorkerAdmission?.(goal.leadSessionId);
        const owner = this.#store.getCollaborationGoal(goal.id), lead = this.#store.getSession(goal.leadSessionId).descriptor;
        const current = this.#store.getCollaborationWorker(workerId), project = this.#store.getTarget(current.targetId);
        if (owner.status !== "active" || owner.leadSessionId !== lead.id || owner.sessionGeneration !== lead.binding.generation
          || lead.archived || lead.deletedAt !== undefined || !this.ownsRuntimeRoute(lead) || !project.descriptor.trusted || isTargetDeleted(project)) {
          throw new AuthorizationError("The Worker no longer has its original Lead and trusted project.");
        }
        if (workspace) assertWorkerWorkspacePlan(this.#store, workspace);
        if (isRecord(operation.body)) this.#assertWorkerReview(lead.targetId, workspace, operation.body["expectedProjectFingerprint"]);
        if (selection) this.#capturePartner(selection, lead.id, current.targetId);
        if (taskModelGroupId !== undefined && (project.descriptor.remoteWorkspace || project.descriptor.backendId !== current.backendId)) {
          throw new AuthorizationError("The Worker model group requires its original local project Backend.");
        }
        this.#assertPluginWorkerPlan(this.#store, goal.leadSessionId, { ...current, existingWorkerId: current.id, route: current,
          ...(taskModelGroupId === undefined ? {} : { taskModelGroupId }) });
      };
      const adopt = (store: OperationalStore, session: StoredSession, routed: boolean, originalGroup?: ProviderGroupStore) => {
        return store.completeDeferredEffectOperation(operation.id, operation.bodyHash, () => {
          assertScope();
          if (taskModelGroupId !== undefined && boundTaskModelGroupId(store, session.descriptor.id, session.descriptor) !== taskModelGroupId) {
            throw new AuthorizationError("The Worker Session did not bind the requested task model group.");
          }
          let live: ProviderGroupStore | undefined;
          try { live = routed ? this.#sessionHost.collaborationGroupForSession?.(session.descriptor) : undefined; }
          catch (error) { if (!originalGroup) throw error; }
          if (originalGroup && !live) throw new WorkerModelComputerUnavailable("Waiting for the original Worker's model computer.");
          const groups = live && (!originalGroup || originalGroup.ownerKey === live.ownerKey) ? originalGroup ?? live : undefined;
          if (routed && !groups) throw new AuthorizationError("The Worker lost its approved model computer.");
          const current = store.getCollaborationWorker(workerId);
          const bound = store.bindCollaborationWorkerSession({ workerId, callerLeadSessionId: goal.leadSessionId,
            expectedRevision: current.revision, sessionId: session.descriptor.id, expectedSessionGeneration: session.descriptor.binding.generation,
            expectedBackendInstanceGeneration: store.getBackend(session.descriptor.backendId).descriptor.instanceGeneration, updatedAt: this.#now() }, groups);
          return { workerId: bound.id };
        });
      };
      const prior = sessionOperation?.status === "completed" ? this.#store.committedCollaborationWorkerSession(worker.createOperationId) : undefined;
      if (partner && !prior) releasePartnerResources = this.partners!.prepareWorker(serviceSessionIdForOperation(sessionOperationId), workerId, assertScope);
      const created = prior ? { value: { sessionId: prior.session.descriptor.id } } : await this.#sessionHost.createServiceSession({
        operationId: sessionOperationId,
        serviceKind: "collaboration",
        ...(partner && { workerPartnerIdentity: partner.identitySource }),
        ...(taskModelGroupId === undefined || pluginModel ? {} : { workerModelGroup: {
          groupId: taskModelGroupId, hasImages: this.#store.readCollaborationInitialImages(workerId) !== undefined
        } }),
        ...(pluginModel ? {
          runtimeBackendId: worker.backendId, explicitModelSourceKey: pluginModel.key,
          providerId: pluginModel.route.providerId, modelId: pluginModel.route.modelId,
          onGroupWorkerAdmitted: (store, session) => {
            assertScope();
            pluginModel.bind(session.descriptor.id);
            adopt(store, session, false);
          }
        } : !plugin ? {
          onGroupWorkerAdmitted: (store, session) => { adopt(store, session, taskModelGroupId === undefined); }
        } : {}),
        ...(isExtensionTaskControlled(this.#store, goal.leadSessionId) && this.#store.getSession(goal.leadSessionId).descriptor.hidden ? { hidden: true } : {}),
        assertServiceScope: assertScope,
        targetId: worker.targetId,
        title: `${goal.title} · ${worker.label}`,
        ...(worker.providerId === undefined ? {} : { providerId: worker.providerId }),
        ...(worker.modelId === undefined ? {} : { modelId: worker.modelId }),
        ...(worker.effort === undefined ? {} : { effort: worker.effort }),
        fastMode: worker.fastMode,
        permissionMode: worker.permissionMode,
        planMode: worker.planMode,
        ...(workspace === undefined ? {} : { workerWorkspace: workspace,
          ...(workspace.createWorktree ? { worktree: { sourceRef: workspace.sourceCommit!, refreshRemote: false } } : {}) }),
        appendSystemPrompt: workerSystemPrompt(goal, worker)
      });
      const session = this.#store.getSession(created.value.sessionId);
      const routed = session.descriptor.backendId !== worker.backendId || worker.providerId !== undefined && worker.providerId !== session.descriptor.providerId
        || worker.modelId !== undefined && worker.modelId !== session.descriptor.modelId;
      const completed = adopt(this.#store, session, routed && !isExtensionTaskControlled(this.#store, goal.leadSessionId), prior?.groups);
      worker = this.#store.getCollaborationWorker(completed.value.workerId);
      const lease = this.#leases.get(worker.id);
      if (lease !== undefined) this.#capacity.markIdle(lease.leaseId);
      return worker;
    } catch (error) {
      if (error instanceof WorkerModelComputerUnavailable) {
        if (!this.#closed && !this.#modelComputerRetries.has(workerId)) {
          const timer = setTimeout(() => {
            this.#modelComputerRetries.delete(workerId);
            if (!this.#closed) void this.#withLock(workerId, () => this.#resumeProvisioning(workerId, true))
              .then(() => this.#ensureInitialAssignment(workerId)).catch(() => undefined);
          }, 5_000);
          timer.unref(); this.#modelComputerRetries.set(workerId, timer);
        }
        if (!recovering) throw error;
        return worker;
      }
      worker = this.#store.getCollaborationWorker(workerId);
      if (worker.status !== "provisioning") {
        if (!recovering) throw error;
        return worker;
      }
      const effect = this.#store.findOperation<{ readonly sessionId: string }>(sessionOperationId);
      if (effect?.status === "started" || (effect?.status === "failed" && interruptedEffect(effect.error))) {
        worker = this.#markWorkerUnknown(worker.id, "COLLABORATION_WORKER_CREATE_UNKNOWN", error);
      } else {
        if (effect?.kind === "create_collaboration_worker_session" && effect.status === "completed" &&
          effect.response?.sessionId === serviceSessionIdForOperation(sessionOperationId) && !worker.sessionId) {
          const childId = effect.response.sessionId, child = this.#store.findSession(childId);
          const unused = () => !this.#store.findCollaborationWorkerBySession(childId) && !this.#store.listCollaborationGoals({ leadSessionId: childId }).length
            && !this.#store.listQueueItems({ sessionId: childId, limit: 1 }).length && !this.#store.listRuns({ sessionId: childId, limit: 1 }).length;
          if (child && child.descriptor.targetId === worker.targetId && !child.descriptor.pinned && !child.descriptor.archived && unused()) {
            try {
              await this.#sessionHost.closeIfActive(childId);
              if (this.#sessionHost.isSessionActive(childId)) throw new StoreError("The unadopted Worker runtime remains active.");
            } catch (cleanupError) {
              worker = this.#markWorkerUnknown(worker.id, "COLLABORATION_WORKER_CREATE_UNKNOWN", cleanupError);
              if (!recovering) throw new CollaborationGoalManagerError("COLLABORATION_WORKER_CREATE_UNKNOWN", "The unadopted Worker runtime could not be retired.");
              return worker;
            }
            if (!this.#sessionHost.isSessionActive(childId) && this.#store.getSession(childId).revision === child.revision && unused()) {
              this.#store.updateSession(childId, { archived: true }, child.revision, this.#now());
            }
          }
        }
        worker = this.#markWorkerFailed(worker.id, error);
      }
      if (!recovering) throw error;
      return worker;
    } finally {
      releasePartnerResources?.();
    }
  }

  async #ensureInitialAssignment(workerId: string, assertCaller?: () => void, initialLeadInput?: ExtensionTaskSourceInput): Promise<CollaborationWorkerRecord> {
    assertCaller?.();
    let worker = this.#store.getCollaborationWorker(workerId);
    if (worker.sessionId === undefined || worker.sessionGeneration === undefined || worker.runtimeReleased || [
      "provisioning", "failed", "stopping", "stopped", "dispatch_unknown", "archived"
    ].includes(worker.status)) return worker;
    const creation = this.#store.getOperation(worker.createOperationId);
    if (!isRecord(creation.body) || typeof creation.body["assignment"] !== "string") {
      throw new StoreError("The worker's original assignment snapshot is unavailable.");
    }
    const assignment = creation.body["assignment"].normalize("NFC").replace(/\r\n?/gu, "\n").trim();
    // An empty initial task creates a ready worker. Later metadata edits are
    // never authority to synthesize a first input during recovery.
    if (assignment === "") return worker;
    const operationId = serviceOperationId(worker.createOperationId, "initial-assignment");
    if (this.#store.findCollaborationDispatchByOperation(operationId) !== undefined) {
      return this.#reconcileWorker(worker.id);
    }
    const goal = this.#store.getCollaborationGoal(worker.goalId);
    await this.sendMessage({
      operationId,
      goalId: goal.id,
      workerId: worker.id,
      callerLeadSessionId: goal.leadSessionId,
      expectedWorkerRevision: worker.revision,
      expectedSessionGeneration: worker.sessionGeneration,
      ...(assertCaller === undefined ? {} : { assertCurrent: assertCaller }),
      ...(initialLeadInput && { initialLeadInput }),
      message: assignment
    });
    worker = this.#reconcileWorker(worker.id);
    return worker;
  }

  async #resumeStop(workerId: string, recovering: boolean, assertCaller?: () => void): Promise<CollaborationWorkerRecord> {
    let worker = this.#store.getCollaborationWorker(workerId);
    if (worker.status !== "stopping") return worker;
    try {
      const operation = this.#store.getOperation(
        this.#findStartedWorkerOperation(worker.id, "stop_collaboration_worker")
      );
      if (isRecord(operation.body) && typeof operation.body["expectedSessionGeneration"] === "number"
        && operation.body["expectedSessionGeneration"] !== worker.sessionGeneration) {
        throw new StoreError("The Worker Session generation changed since the stop was admitted.");
      }
      if (worker.sessionId !== undefined) {
        const sessionId = worker.sessionId;
        const mustAbort = activeRunsFor(this.#store, sessionId).filter(({ descriptor }) => {
          if (descriptor.state !== "queued") return true;
          const queue = this.#store.findQueueItemByRunId(sessionId, descriptor.id);
          return queue?.state === "dispatching" || queue?.state === "dispatch_unknown";
        });
        if (recovering && mustAbort.length > 0 && !this.#sessionHost.isSessionActive(sessionId)) {
          throw new CollaborationGoalManagerError(
            "COLLABORATION_WORKER_STOP_UNKNOWN",
            "Worker stop was interrupted while native work remained active."
          );
        }
        for (const run of mustAbort) {
          assertCaller?.();
          await this.#sessionHost.abort(sessionId, run.descriptor.id);
        }
        assertCaller?.();
        await this.#sessionHost.closeIfActive(sessionId);
        for (const dispatch of this.#store.listCollaborationDispatches({
          workerId: worker.id,
          statuses: ["queued"]
        })) {
          if (dispatch.queueItemId === undefined) continue;
          const queue = this.#store.getQueueItem(dispatch.queueItemId);
          if (["accepted", "dispatching", "backend_accepted", "dispatch_unknown"].includes(queue.state)) {
            this.#store.cancelCollaborationDispatch({
              dispatchId: dispatch.id,
              callerLeadSessionId: dispatch.callerLeadSessionId,
              expectedDispatchRevision: dispatch.revision,
              expectedQueueRevision: queue.revision,
              traceId: `collaboration:stop:${worker.id}`,
              updatedAt: this.#now()
            });
          }
        }
      }
      const completed = this.#store.completeDeferredEffectOperation(
        operation.id,
        operation.bodyHash,
        (store) => {
          const current = store.getCollaborationWorker(workerId);
          if (current.sessionId !== undefined) {
            for (const run of activeRunsFor(store, current.sessionId)) {
              store.updateRunState({
                runId: run.descriptor.id,
                state: "aborted",
                endedAt: this.#now(),
                traceId: `collaboration:stop:${current.id}`,
                operationId: operation.id
              });
            }
          }
          const stopped = store.updateCollaborationWorkerState({
            workerId: current.id,
            callerLeadSessionId: store.getCollaborationGoal(current.goalId).leadSessionId,
            expectedRevision: current.revision,
            status: "stopped",
            runtimeReleased: true,
            error: null,
            updatedAt: this.#now()
          });
          return { workerId: stopped.id };
        }
      );
      worker = this.#store.getCollaborationWorker(completed.value.workerId);
      const lease = this.#leases.get(worker.id);
      if (lease !== undefined) this.#capacity.release(lease.leaseId);
      this.#leases.delete(worker.id);
      return worker;
    } catch (error) {
      worker = this.#markWorkerUnknown(worker.id, "COLLABORATION_WORKER_STOP_UNKNOWN", error);
      if (!recovering) throw error;
      return worker;
    }
  }

  async #stopWorkerLocked(input: {
    readonly operationId: string;
    readonly workerId: string;
    readonly callerLeadSessionId: string;
    readonly expectedRevision: bigint;
    readonly expectedSessionGeneration?: number;
  }, assertCaller?: () => void): Promise<{ readonly tree: CollaborationGoalTreeView; readonly worker: CollaborationWorkerRecord }> {
    assertCaller?.();
    const claim = this.#store.claimDeferredEffectOperation<{ readonly workerId: string }>(
      {
        id: input.operationId,
        kind: "stop_collaboration_worker",
        body: {
          ...input,
          expectedRevision: input.expectedRevision.toString(10),
          expectedSessionGeneration: input.expectedSessionGeneration ?? null
        }
      },
      (store) => {
        const worker = store.getCollaborationWorker(input.workerId);
        assertWorkerRevision(worker, input.expectedRevision);
        const goal = store.getCollaborationGoal(worker.goalId);
        if (goal.status === "archived") {
          throw new StoreError("An archived collaboration Goal cannot stop a worker.");
        }
        store.updateCollaborationWorkerState({
          workerId: worker.id,
          callerLeadSessionId: input.callerLeadSessionId,
          expectedRevision: worker.revision,
          ...(input.expectedSessionGeneration === undefined
            ? {}
            : { expectedSessionGeneration: input.expectedSessionGeneration }),
          status: "stopping",
          runtimeReleased: false,
          error: null,
          updatedAt: this.#now()
        });
      }
    );
    if (!claim.claimed) {
      const worker = this.#store.getCollaborationWorker(claim.value.workerId);
      return { tree: this.#tree(worker.goalId), worker };
    }
    const worker = await this.#resumeStop(input.workerId, false, assertCaller);
    assertCaller?.();
    return { tree: this.#tree(worker.goalId), worker };
  }

  async #releaseWorkerLocked(input: {
    readonly operationId: string;
    readonly workerId: string;
    readonly callerLeadSessionId: string;
    readonly expectedRevision: bigint;
    readonly expectedSessionGeneration: number;
  }, assertCaller?: () => void): Promise<{ readonly tree: CollaborationGoalTreeView; readonly worker: CollaborationWorkerRecord }> {
    assertCaller?.();
    const claim = this.#store.claimDeferredEffectOperation<{ readonly workerId: string }>(
      {
        id: input.operationId,
        kind: "release_collaboration_worker",
        body: { ...input, expectedRevision: input.expectedRevision.toString(10) }
      },
      (store) => {
        const worker = store.getCollaborationWorker(input.workerId);
        assertWorkerRevision(worker, input.expectedRevision);
        const goal = store.getCollaborationGoal(worker.goalId);
        if (goal.leadSessionId !== input.callerLeadSessionId) {
          throw new AuthorizationError("Only the collaboration lead can release a worker runtime.");
        }
        if (goal.status === "archived") {
          throw new StoreError("An archived collaboration Goal cannot release a worker runtime.");
        }
        if (worker.sessionId === undefined || worker.sessionGeneration !== input.expectedSessionGeneration) {
          throw new StoreError("The collaboration worker Session generation changed before release.");
        }
        if (worker.runtimeReleased) return;
        if (!["idle", "completed", "failed"].includes(worker.status)) {
          throw new StoreError("Only a proven-idle collaboration worker can release its runtime.");
        }
        if (activeRunsFor(store, worker.sessionId).length > 0 || store.listQueueItems({
          sessionId: worker.sessionId,
          states: ["accepted", "dispatching", "backend_accepted", "dispatch_unknown"]
        }).length > 0) {
          throw new StoreError("A collaboration worker with active work cannot release its runtime.");
        }
      }
    );
    if (!claim.claimed) {
      const worker = this.#store.getCollaborationWorker(claim.value.workerId);
      return { tree: this.#tree(worker.goalId), worker };
    }
    try {
      const worker = this.#store.getCollaborationWorker(input.workerId);
      if (worker.sessionId !== undefined) await this.#sessionHost.closeIfActive(worker.sessionId);
      const operation = this.#store.getOperation(input.operationId);
      const completed = this.#store.completeDeferredEffectOperation(
        operation.id,
        operation.bodyHash,
        (store) => {
          const current = store.getCollaborationWorker(input.workerId);
          const released = current.runtimeReleased
            ? current
            : store.updateCollaborationWorkerState({
                workerId: current.id,
                callerLeadSessionId: input.callerLeadSessionId,
                expectedRevision: current.revision,
                expectedSessionGeneration: input.expectedSessionGeneration,
                status: current.status,
                runtimeReleased: true,
                updatedAt: this.#now()
              });
          return { workerId: released.id };
        }
      );
      const released = this.#store.getCollaborationWorker(completed.value.workerId);
      const lease = this.#leases.get(released.id);
      if (lease !== undefined) this.#capacity.release(lease.leaseId);
      this.#leases.delete(released.id);
      return { tree: this.#tree(released.goalId), worker: released };
    } catch (error) {
      const worker = this.#markWorkerUnknown(input.workerId, "COLLABORATION_WORKER_RELEASE_UNKNOWN", error);
      throw new CollaborationGoalManagerError(
        "COLLABORATION_WORKER_RELEASE_UNKNOWN",
        worker.lastError?.message ?? "Worker runtime release could not be confirmed."
      );
    }
  }

  async #releaseIdleLease(lease: WorkerCapacityLease): Promise<void> {
    const worker = this.#store.findCollaborationWorker(lease.workerId);
    if (worker === undefined || worker.runtimeReleased || worker.sessionGeneration === undefined) {
      this.#leases.delete(lease.workerId);
      return;
    }
    const goal = this.#store.getCollaborationGoal(worker.goalId);
    await this.#withLock(worker.id, async () => {
      await this.#releaseWorkerLocked({
        operationId: serviceOperationId(`${worker.id}:${worker.revision.toString(10)}`, "idle-release"),
        workerId: worker.id,
        callerLeadSessionId: goal.leadSessionId,
        expectedRevision: worker.revision,
        expectedSessionGeneration: worker.sessionGeneration!
      });
    });
  }

  #recoverPreparingDispatches(): void {
    for (const dispatch of this.#store.listCollaborationDispatches({ statuses: ["preparing"] })) {
      const operation = this.#store.findOperation<EnqueueResult>(dispatch.operationId);
      if (operation?.status === "completed" && operation.response !== undefined) {
        this.#store.bindCollaborationDispatchQueue({
          dispatchId: dispatch.id,
          expectedRevision: dispatch.revision,
          queueItemId: operation.response.queueItemId,
          updatedAt: this.#now()
        });
      } else {
        this.#store.markCollaborationDispatchUnknown({
          dispatchId: dispatch.id,
          expectedRevision: dispatch.revision,
          updatedAt: this.#now()
        });
      }
    }
  }

  #recoverInterruptedLifecycleEffects(): void {
    const kinds = ["wake_collaboration_worker", "release_collaboration_worker"] as const;
    const operations = kinds.flatMap(kind => this.#store.listOperations({ kind, limit: 100_000 }))
      .filter(operation => operation.status === "started" || operation.status === "failed" && interruptedEffect(operation.error))
      .sort((left, right) => right.createdAt - left.createdAt);
    for (const operation of operations) {
      const code = operation.kind === "wake_collaboration_worker"
        ? "COLLABORATION_WORKER_WAKE_UNKNOWN" as const
        : operation.kind === "release_collaboration_worker"
          ? "COLLABORATION_WORKER_RELEASE_UNKNOWN" as const
          : undefined;
      if (code === undefined || !isRecord(operation.body)) continue;
      const workerId = operation.body["workerId"];
      if (typeof workerId !== "string") continue;
      const worker = this.#store.findCollaborationWorker(workerId);
      if (worker === undefined || worker.status === "archived" || worker.status === "stopped") continue;
      if (typeof operation.body["expectedSessionGeneration"] === "number" && operation.body["expectedSessionGeneration"] !== worker.sessionGeneration) continue;
      if (operation.status === "failed" && worker.updatedAt > operation.updatedAt) continue;
      if (worker.status === "dispatch_unknown" && worker.lastError && unresolvedWorkerEffectCode(worker.lastError.code)) continue;
      this.#markWorkerUnknown(
        worker.id,
        code,
        new Error(`${operation.kind} was interrupted before its native outcome was confirmed.`)
      );
    }
  }

  #reconcileWorker(workerId: string): CollaborationWorkerRecord {
    let worker = this.#store.getCollaborationWorker(workerId);
    if (worker.status === "dispatch_unknown" && worker.lastError !== undefined
      && unresolvedWorkerEffectCode(worker.lastError.code)) return worker;
    if (worker.sessionId === undefined || worker.sessionGeneration === undefined || worker.runtimeReleased || [
      "provisioning", "stopping", "stopped", "archived"
    ].includes(worker.status)) return worker;
    const queues = this.#store.listQueueItems({
      sessionId: worker.sessionId,
      states: ["accepted", "dispatching", "backend_accepted", "dispatch_unknown"]
    });
    const runs = activeRunsFor(this.#store, worker.sessionId);
    const unknown = queues.some((item) => item.state === "dispatch_unknown")
      || runs.some((run) => run.descriptor.state === "dispatch_unknown");
    const running = queues.some((item) => item.state === "dispatching" || item.state === "backend_accepted")
      || runs.some((run) => ["running", "waiting", "retrying"].includes(run.descriptor.state));
    const queued = queues.some((item) => item.state === "accepted")
      || runs.some((run) => run.descriptor.state === "queued");
    let status: CollaborationWorkerRecord["status"];
    let error: PublicError | null | undefined;
    if (unknown) {
      status = "dispatch_unknown";
    } else if (running) {
      status = "running";
    } else if (queued) {
      status = "queued";
    } else {
      // Wake advances the Session generation without creating a Run. A settled
      // Run from the released generation must not turn the newly idle worker
      // back into completed/failed or invalidate the revision returned by wake.
      const currentRun = this.#store.findLatestRunForSessionGeneration(
        worker.sessionId,
        worker.sessionGeneration
      );
      status = currentRun?.descriptor.state === "completed"
        ? "completed"
        : currentRun?.descriptor.state === "failed"
          ? "failed"
          : "idle";
      error = currentRun?.descriptor.state === "failed" ? currentRun.descriptor.error ?? null : null;
    }
    const settled = status === "idle" || status === "completed" || status === "failed";
    if (worker.status !== status || (settled && worker.idleSince === undefined) ||
        (!settled && worker.idleSince !== undefined)) {
      try {
        worker = this.#store.updateCollaborationWorkerState({
          workerId: worker.id,
          expectedRevision: worker.revision,
          expectedSessionGeneration: worker.sessionGeneration,
          status,
          runtimeReleased: false,
          idleSince: settled ? this.#now() : null,
          ...(error === undefined ? {} : { error }),
          updatedAt: this.#now()
        });
      } catch {
        worker = this.#store.getCollaborationWorker(worker.id);
      }
    }
    const lease = this.#leases.get(worker.id);
    if (lease !== undefined) {
      if (settled) this.#capacity.markIdle(lease.leaseId);
      else this.#capacity.markActive(lease.leaseId);
    }
    return worker;
  }

  #capturePartner(selection: SelectedPartner, leadId: string, targetId: string) {
    if (!this.partners) throw new StoreError("Local collaboration Partners are unavailable.");
    return this.partners.capture(selection, leadId, targetId);
  }

  #projectGoal(goal: CollaborationGoalRecord): CollaborationGoalTreeView["goal"] {
    const leadPartner = assignedPartner(this.#store, goal.id);
    return leadPartner ? { ...goal, leadPartner } : goal;
  }

  #tree(goalId: string, reachable?: WorkerReachability): CollaborationGoalTreeView {
    const goal = this.#store.getCollaborationGoal(goalId);
    const workers = this.#store.listCollaborationWorkers({ goalId, includeArchived: true }).map(worker => this.projectWorker(worker));
    const queue = this.#store.listCollaborationDispatches({ goalId }).map((dispatch) => {
      const queueItem = dispatch.queueItemId === undefined
        ? undefined
        : this.#store.getQueueItem(dispatch.queueItemId);
      return { dispatch, ...(queueItem === undefined ? {} : { queueItem }) };
    });
    return {
      goal: this.#projectGoal(goal),
      workers,
      pairedWorkers: pairedWorkers(this.#store, goalId).map(row => publicPairedWorker(this.#store, row, reachable?.(row.worker))),
      queue,
      ...(() => {
        const focused = workers.find((worker) => worker.focused && worker.status !== "archived");
        return focused === undefined ? {} : { focusedWorkerId: focused.id };
      })()
    };
  }

  workerModelDevice(backendId: string): string {
    if (this.#store.getBackend(backendId).descriptor.adapterKind !== "hosted") return "local";
    const models = this.#sessionHost.taskModelComputers;
    if (!models) throw new CollaborationGoalManagerError("ROUTE_UNAVAILABLE", "The model computer is unavailable.");
    return models.location(backendId).device;
  }

  async setWorkerRuntime(
    input: {
      readonly goalId: string;
      readonly workerRef: string;
      readonly callerLeadSessionId: string;
      readonly expectedGeneration?: number;
      readonly captureController?: () => { readonly deviceId: string; readonly assertCurrent: () => void };
      readonly patch: {
        readonly backendId?: string;
        readonly providerDeviceId?: string;
        readonly providerId?: string | null;
        readonly modelId?: string;
        readonly modelGroup?: string;
        readonly effort?: string;
        readonly fastMode?: boolean | "ultrafast";
      };
      readonly signal?: AbortSignal;
    },
    assertCaller?: () => void
  ): Promise<{
    readonly workerId: string;
    readonly sessionId: string;
    readonly modelGroup?: string;
    readonly result: SessionRuntimeMutationResult;
  }> {
    this.#assertOpen();
    const assertCurrent = () => { input.signal?.throwIfAborted(); assertCaller?.(); };
    assertCurrent();
    const goal = this.#store.getCollaborationGoal(input.goalId);
    if (goal.status !== "active") {
      throw new CollaborationGoalManagerError("WORKER_NOT_MUTABLE", "Cannot change worker runtime on an inactive Goal.");
    }
    const lead = this.#store.getSession(input.callerLeadSessionId).descriptor;
    if (goal.leadSessionId !== input.callerLeadSessionId || lead.binding.generation !== goal.sessionGeneration) {
      throw new AuthorizationError("Only the active Goal Lead can change a worker runtime.");
    }
    const workers = this.#store.listCollaborationWorkers({ goalId: input.goalId, includeArchived: true });
    const worker = workers.find((candidate) => candidate.id === input.workerRef || candidate.sessionId === input.workerRef);
    if (worker === undefined) {
      const remote = pairedWorkers(this.#store, input.goalId).find(({ worker: paired }) =>
        paired.workerId === input.workerRef || paired.sessionId === input.workerRef
      );
      if (remote !== undefined) {
        throw new CollaborationGoalManagerError("REMOTE_WORKER_NOT_SUPPORTED", "In-place runtime switching is not supported for remote paired workers.");
      }
      throw new StoreError(`Collaboration worker not found: ${input.workerRef}`);
    }
    if (worker.status === "archived" || worker.status === "stopping" || worker.status === "stopped"
      || worker.sessionId === undefined || worker.sessionGeneration === undefined) {
      throw new CollaborationGoalManagerError("WORKER_NOT_MUTABLE", "Cannot change runtime on a stopped, archived, or unprovisioned worker.");
    }
    const { patch } = input;
    if (
      patch.modelGroup !== undefined
      && (patch.backendId !== undefined || patch.providerDeviceId !== undefined || patch.providerId !== undefined || patch.modelId !== undefined)
    ) {
      throw new CollaborationGoalManagerError("INVALID_ARGS", "model_group cannot be combined with backend_id, provider_device_id, provider_id, or model.");
    }
    if (patch.backendId !== undefined && (patch.modelId === undefined || patch.modelId === "")) {
      throw new CollaborationGoalManagerError("INVALID_ARGS", "model is required when backend_id is specified.");
    }
    if (
      patch.modelGroup === undefined
      && patch.backendId === undefined
      && patch.providerDeviceId === undefined
      && patch.providerId === undefined
      && patch.modelId === undefined
      && patch.effort === undefined
      && patch.fastMode === undefined
    ) {
      throw new CollaborationGoalManagerError("INVALID_ARGS", "At least one runtime selection axis is required.");
    }
    const sessionId = worker.sessionId;
    const target = { goalId: goal.id, leadSessionId: goal.leadSessionId, goalRevision: goal.revision,
      workerId: worker.id, workerRevision: worker.revision, sessionId, sessionGeneration: BigInt(worker.sessionGeneration) };
    const models = this.#sessionHost.taskModelComputers;
    let owner: ReturnType<NonNullable<typeof input.captureController>> | undefined;
    const controller = () => {
      owner ??= input.captureController?.();
      if (!owner?.deviceId) throw new AuthorizationError("Selecting a model computer requires the original owner input.");
      owner.assertCurrent();
      return owner.deviceId;
    };
    const builtin = (backendId: string) => {
      const kind = this.#store.getBackend(backendId).descriptor.adapterKind;
      if (kind === "hosted") controller();
      if (kind === "plugin-acp" || kind === "hosted" && models?.location(backendId).engine === "plugin-acp") {
        throw new CollaborationGoalManagerError("UNSUPPORTED_CAPABILITY", "Change a plugin engine in the Worker's own task window.");
      }
      if (kind === "hosted" && !models) throw new CollaborationGoalManagerError("ROUTE_UNAVAILABLE", "The model computer is unavailable.");
    };
    const assertWorker = () => {
      assertCurrent();
      owner?.assertCurrent();
      const workerSession = currentWorkerRuntimeSession(this.#store, target);
      if (!workerSession) throw new CollaborationGoalManagerError("WORKER_NOT_MUTABLE", "The worker or its team changed.");
      if (isExtensionTaskControlled(this.#store, input.callerLeadSessionId)
        && (patch.modelGroup !== undefined || patch.providerDeviceId !== undefined
          || (patch.backendId !== undefined && patch.backendId !== workerSession.backendId))) {
        throw new AuthorizationError("A plugin team worker cannot switch backends or model groups outside its approved plan.");
      }
    };
    return this.#withLock(worker.id, async () => {
      assertWorker();
      if (this.#sessionHost.getSessionRuntimeControl === undefined || this.#sessionHost.setSessionRuntimeControl === undefined) {
        throw new CollaborationGoalManagerError("COLLABORATION_WORKER_ROUTE_UNAVAILABLE", "Runtime switching is unavailable on this host.");
      }
      const snapshot = this.#sessionHost.getSessionRuntimeControl(sessionId);
      const expectedGeneration = input.expectedGeneration ?? snapshot.generation;
      const base = snapshot.pending?.profile ?? snapshot.effective;
      builtin(worker.backendId);
      if (patch.backendId) builtin(patch.backendId);
      else if (base) builtin(base.backendId);
      let result: SessionRuntimeMutationResult;
      if (patch.modelGroup !== undefined) {
        if (this.#sessionHost.selectRuntimeModelGroup === undefined) {
          throw new CollaborationGoalManagerError("COLLABORATION_WORKER_ROUTE_UNAVAILABLE", "Task model groups are unavailable on this host.");
        }
        result = await this.#sessionHost.selectRuntimeModelGroup({
          sessionId, workerId: worker.id,
          modelController: controller,
          groupId: patch.modelGroup,
          expectedGeneration,
          ...(patch.effort === undefined ? {} : { effort: patch.effort }),
          ...(patch.fastMode === undefined ? {} : { fastMode: patch.fastMode }),
          assertAuthority: assertWorker,
          ...(input.signal === undefined ? {} : { signal: input.signal })
        });
      } else {
        const backendId = patch.backendId ?? base?.backendId ?? worker.backendId;
        const currentDevice = this.workerModelDevice(backendId);
        const device = patch.providerDeviceId ?? currentDevice;
        if (patch.backendId && currentDevice !== device) {
          throw new CollaborationGoalManagerError("INVALID_ARGS", "The selected Backend belongs to another model computer.");
        }
        const explicit = patch.providerDeviceId !== undefined || device !== "local";
        const selected = explicit && models?.select(device === "local" ? "" : controller(), device, patch, base);
        if (explicit && !selected) throw new CollaborationGoalManagerError("ROUTE_UNAVAILABLE", "The model directory is unavailable.");
        const remote = selected && device !== "local" ? models!.capture(controller(), selected.route) : undefined;
        const assertSelection = () => { assertWorker(); if (selected) selected.check(); remote?.check(); };
        assertSelection();
        result = await this.#sessionHost.setSessionRuntimeControl({
          sessionId, workerId: worker.id,
          expectedGeneration,
          modelSource: remote?.proof,
          patch: {
            ...(patch.backendId === undefined ? {} : { backendId: patch.backendId }),
            ...(patch.providerId === undefined ? {} : { providerId: patch.providerId }),
            ...(patch.modelId === undefined ? {} : { modelId: patch.modelId }),
            ...(patch.providerDeviceId !== undefined && selected ? selected.route : {}),
            ...(patch.effort === undefined ? {} : { effort: patch.effort }),
            ...(patch.fastMode === undefined ? {} : { fastMode: patch.fastMode })
          },
          source: "agent",
          assertAuthority: assertSelection,
          allowNativeProviderHandoff: true
        });
        assertSelection();
      }
      return {
        workerId: worker.id,
        sessionId,
        ...(patch.modelGroup === undefined ? {} : { modelGroup: patch.modelGroup }),
        result
      };
    });
  }

  projectWorker(worker: CollaborationWorkerRecord): CollaborationWorkerProjection {
    const session = worker.sessionId ? this.#store.findSession(worker.sessionId)?.descriptor : undefined;
    const control = session && !session.archived && !session.deletedAt && !worker.runtimeReleased
      ? this.#sessionHost.getSessionRuntimeControl?.(session.id) : undefined;
    const selection = control?.pending?.profile ?? control?.effective ?? session;
    const taskModelGroupId = session && boundTaskModelGroupId(this.#store, session.id, selection);
    const partner = assignedPartner(this.#store, worker.id);
    const { providerId: _oldProvider, modelId: _oldModel, effort: _oldEffort, ...workerBase } = worker;
    const projected: CollaborationWorkerProjection = !session || !selection
      ? { ...worker, ...(partner && { partner }), ...(taskModelGroupId && { taskModelGroupId }) }
      : {
          ...workerBase,
          backendId: selection.backendId,
          targetId: session.targetId,
          ...(selection.providerId !== undefined && { providerId: selection.providerId }),
          ...(selection.modelId !== undefined && { modelId: selection.modelId }),
          ...(selection.effort !== undefined && { effort: selection.effort }),
          fastMode: selection.fastMode,
          ...(partner && { partner }),
          ...(taskModelGroupId && { taskModelGroupId })
        };
    const binding = session ? readWorkerWorkspaceBinding(this.#store, session.id) : undefined;
    if (!binding) return projected;
    const plan = this.#store.findSetting<WorkerWorkspacePlan>("service", worker.id, WORKER_WORKSPACE_PLAN_KEY)?.value;
    return { ...projected, workspace: { workingDirectory: binding.path,
      ...(session?.worktree === undefined ? {} : { worktreePath: session.worktree.path }),
      ...(plan?.sourceRef === undefined ? {} : { sourceRef: plan.sourceRef, sourceKind: plan.sourceKind }) } };
  }

  #restoreLease(worker: CollaborationWorkerRecord): WorkerCapacityLease {
    const lease = this.#capacity.restore({
      ownerId: worker.goalId,
      workerId: worker.id,
      state: ["idle", "completed", "failed"].includes(worker.status) ? "idle" : "active",
      acquiredAt: worker.createdAt,
      ...(worker.idleSince === undefined ? {} : { idleSince: worker.idleSince })
    });
    this.#leases.set(worker.id, lease);
    return lease;
  }

  #ensureRestoredLease(worker: CollaborationWorkerRecord): WorkerCapacityLease | undefined {
    if (!occupiesCapacity(worker)) return undefined;
    return this.#leases.get(worker.id) ?? this.#restoreLease(worker);
  }

  #markWorkerUnknown(workerId: string, code: string, error: unknown): CollaborationWorkerRecord {
    const current = this.#store.getCollaborationWorker(workerId);
    if (current.status === "archived" || current.status === "stopped") return current;
    return this.#store.updateCollaborationWorkerState({
      workerId: current.id,
      expectedRevision: current.revision,
      status: "dispatch_unknown",
      runtimeReleased: false,
      idleSince: null,
      error: collaborationPublicError(code, error, true),
      updatedAt: this.#now()
    });
  }

  #markWorkerFailed(workerId: string, error: unknown): CollaborationWorkerRecord {
    const failed = this.#store.transaction((store) => {
      const current = store.getCollaborationWorker(workerId);
      const operation = store.getOperation(current.createOperationId);
      if (operation.status === "started") store.failEffectOperation(operation.id, operation.bodyHash, error);
      return store.updateCollaborationWorkerState({
        workerId: current.id,
        expectedRevision: current.revision,
        status: "failed",
        runtimeReleased: true,
        idleSince: this.#now(),
        error: collaborationPublicError("COLLABORATION_WORKER_CREATE_FAILED", error, false),
        updatedAt: this.#now()
      });
    });
    const lease = this.#leases.get(workerId);
    if (lease !== undefined) this.#capacity.release(lease.leaseId);
    this.#leases.delete(workerId);
    return failed;
  }

  #findStartedWorkerOperation(workerId: string, kind: string): string {
    const operation = this.#store.listOperations({ kind, status: "started", limit: 100_000 })
      .find((candidate) => isRecord(candidate.body) && candidate.body["workerId"] === workerId);
    if (operation === undefined) {
      throw new OperationInProgressError(`missing-${kind}-${workerId}`);
    }
    return operation.id;
  }

  #assertWorkerOperationBody(operationId: string, body: unknown): void {
    const operation = this.#store.getOperation(operationId);
    if (operation.bodyHash !== operationBodyHash(body)) {
      throw new StoreError(`Operation ${operationId} was reused with different collaboration input.`);
    }
  }

  #assertDispatchReplay(
    dispatch: CollaborationDispatchRecord,
    input: {
      readonly operationId: string;
      readonly goalId: string;
      readonly workerId: string;
      readonly callerLeadSessionId: string;
      readonly expectedSessionGeneration: number;
      readonly message: string;
      readonly delivery?: "queue" | "steer";
    },
    imageSelection?: string
  ): void {
    const worker = this.#store.getCollaborationWorker(input.workerId);
    const goal = this.#store.getCollaborationGoal(input.goalId);
    const operation = this.#store.getOperation(input.operationId ?? dispatch.operationId);
    if (
      operation.kind !== "service_send_input" || operation.status !== "completed" || !isRecord(operation.body) ||
      operation.body["assignmentWorkerId"] !== (input.delivery === "steer" ? worker.id : undefined) ||
      operation.body["collaborationImageSelection"] !== imageSelection ||
      dispatch.operationId !== operation.id || dispatch.goalId !== goal.id ||
      dispatch.workerId !== worker.id || dispatch.callerLeadSessionId !== input.callerLeadSessionId ||
      dispatch.message !== input.message || goal.leadSessionId !== input.callerLeadSessionId ||
      goal.status !== "active" || worker.sessionGeneration !== input.expectedSessionGeneration ||
      worker.sessionId === undefined || worker.runtimeReleased || worker.status === "archived"
    ) {
      throw new StoreError(`Operation ${operation.id} was reused with different collaboration input or authority.`);
    }
  }

  #withLock<T>(key: string, action: () => Promise<T>): Promise<T> {
    const predecessor = this.#locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const tail = predecessor.catch(() => undefined).then(() => gate);
    this.#locks.set(key, tail);
    return predecessor.catch(() => undefined).then(action).finally(() => {
      release();
      if (this.#locks.get(key) === tail) this.#locks.delete(key);
    });
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error("Collaboration Goal manager is closed.");
  }
}

function unresolvedWorkerEffectCode(code: string): boolean {
  return code === "COLLABORATION_WORKER_CREATE_UNKNOWN"
    || code === "COLLABORATION_WORKER_WAKE_UNKNOWN"
    || code === "COLLABORATION_WORKER_STOP_UNKNOWN"
    || code === "COLLABORATION_WORKER_RELEASE_UNKNOWN";
}

function interruptedEffect(error: unknown): boolean {
  return isRecord(error) && error["code"] === "EFFECT_OUTCOME_UNKNOWN" && error["stateMayHaveChanged"] === true;
}

function activeRunsFor(store: OperationalStore, sessionId: string): StoredRun[] {
  return store.listRuns({ sessionId, activeOnly: true });
}

function occupiesCapacity(worker: CollaborationWorkerRecord): boolean {
  return !worker.runtimeReleased && !["stopped", "archived"].includes(worker.status);
}

function assertWorkerRevision(worker: CollaborationWorkerRecord, expected: bigint): void {
  if (worker.revision !== expected) {
    throw new RevisionConflictError("Collaboration worker", worker.id, expected, worker.revision);
  }
}

function collaborationId(prefix: string, seed: string): string {
  return `${prefix}:${seed}`.slice(0, 256);
}

function serviceOperationId(seed: string, kind: string): string {
  return `${kind}:${createHash("sha256").update(seed).digest("hex")}`;
}

export function workerSystemPrompt(goal: CollaborationGoalRecord, worker: CollaborationWorkerRecord): string {
  return [
    "# Collaboration worker",
    WORKER_QUESTION_DENIAL,
    `You are the durable worker ${JSON.stringify(worker.label)} with role ${JSON.stringify(worker.role)}.`,
    `Your worker_id is ${JSON.stringify(worker.id)}. Use the native send_to_lead tool to report to your Lead.`,
    "Work only on assignments sent by the lead task. Preserve concrete evidence in this visible task and report concise results.",
    "# Goal",
    goal.objective,
    "# Initial assignment",
    worker.assignment
  ].join("\n\n");
}

function servicePrompt(text: string, images: PromptInput["images"] = []): PromptInput {
  return { text, images, files: [], mentions: [], disposition: "prompt" };
}

function createWorkerOperationBody(input: {
  readonly leadInput?: ExtensionTaskSourceInput;
  readonly expectedProjectFingerprint?: string;
  readonly partner?: SelectedPartner;
  readonly inheritPartnerSpeed?: true;
  readonly goalId: string;
  readonly callerLeadSessionId: string;
  readonly expectedGoalRevision: bigint;
  readonly parentWorkerId?: string;
  readonly label: string;
  readonly role: string;
  readonly assignment: string;
  readonly taskModelGroupId?: string;
  readonly route: WorkerRouteInput;
  readonly workspace?: WorkerWorkspaceRequest;
  readonly images?: CollaborationImageHandoff;
  readonly signal?: AbortSignal;
}): unknown {
  const { signal: _signal, images, leadInput: _leadInput, ...logical } = input;
  return {
    ...logical,
    ...(images && { initialImageSelection: images.digest }),
    expectedGoalRevision: input.expectedGoalRevision.toString(10),
    parentWorkerId: input.parentWorkerId ?? null
  };
}

function queueMutationBody(input: {
  readonly dispatchId: string;
  readonly callerLeadSessionId: string;
  readonly expectedDispatchRevision: bigint;
  readonly expectedQueueRevision: bigint;
  readonly message?: string;
}): unknown {
  return {
    ...input,
    expectedDispatchRevision: input.expectedDispatchRevision.toString(10),
    expectedQueueRevision: input.expectedQueueRevision.toString(10)
  };
}

function collaborationPublicError(code: string, error: unknown, stateMayHaveChanged: boolean): PublicError {
  return toPublicError(error, {
    code,
    phase: "collaboration",
    retryable: true,
    stateMayHaveChanged,
    recovery: stateMayHaveChanged
      ? "Inspect the durable worker and Queue state before retrying."
      : "Correct the worker route or retry the action."
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
