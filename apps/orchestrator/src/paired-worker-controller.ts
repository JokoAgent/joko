import { create, isMessage } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { AuthorizationError, NotFoundError, operationBodyHash, RevisionConflictError, StoreError, TaskShareStore, type ConnectionRecord, type OperationalStore } from "@joko/store";
import { WorkerHardLimitError, type CollaborationSettings } from "@joko/runtime-governance";
import type { SessionHost } from "./session-host.js";
import { CollaborationGoalManagerError, type CollaborationGoalManager } from "./collaboration-goal-manager.js";
import { PRIVATE_WORKER_RESOURCES_KEY } from "./collaboration-partners.js";
import { fromProtoRouteIdentity } from "./device-peer-connect-service.js";
import { assertPairedWorkerLabelAvailable } from "./collaboration-worker-label.js";
import {
  deviceInboundReplyBlockReason,
  DevicePeerAuthorityError,
  originalDeviceControlRelation,
  toProtoReplyAccessBlockReason,
  type DevicePeerOwner,
} from "./device-peer-owner.js";
import { collaborationInputDelivery } from "./collaboration-input-delivery.js";
import type { WorkerSourceLabels } from "./paired-worker-binding.js";
import { listCollaborationExecutionTargets } from "./collaboration-peer-catalog.js";
import { pairedSessionId, pairedWorkerActivityObservation, pairedWorkerCommand, pairedWorkerDirectory, pairedWorkerDirectoryFingerprint, pairedWorkerId, pairedWorkerInterruptPlan, pairedWorkerOpenProfileObservation, pairedWorkerProject, pairedWorkerReceipt, pairedWorkerReceiptObservation, pairedWorkerReportNotAdmitted, pairedWorkerReportReceiptId, pairedWorkerReportRejectionId, pairedWorkerSettlement,
  type PairedWorkerActivityQuery, type PairedWorkerBoundProfileQuery, type PairedWorkerCommand, type PairedWorkerInterruptPlan, type PairedWorkerInterruptQuery, type PairedWorkerOpenedProfile, type PairedWorkerProject, type PairedWorkerReceipt, type PairedWorkerSettlementQuery, type PairedWorkerStopOutcome } from "./paired-worker-execution.js";

const roster = "paired-collaboration-workers-v1";
const receipts = "paired-collaboration-operations-v1";
const awaitingReports = "paired-worker-awaiting-reports-v1";
const assignmentPrefix = "paired-assignment:";
const recoveredProfileKey = "paired-worker-opened-profile-v1";
const reportKey = (workerId: string, operationId: string) => pairedWorkerId("paired-auto-report", workerId, operationId);
const capabilities = ["collaboration_workers", "native_agents", "files", "process"] as const;
const MAX_CONCURRENT_WORKER_ACTIVITY_QUERIES = 6;

interface PairedWorkerTurnObservation {
  readonly workerId: string;
  readonly leadSessionId: string;
  readonly sessionId: string;
  readonly running: boolean;
  current(): boolean;
}

export interface OutgoingPairedWorker {
  source?: WorkerSourceLabels;
  workerId: string; goalId: string; leadSessionId: string; controllerDeviceId: string; deviceId: string; deviceName: string;
  relationId: string; relationRevision: string; project: PairedWorkerProject; leadProjectRevision: string;
  leadNativeBinding?: { opaqueRef: string; nativeSessionId?: string };
  label: string; role: string; state: "opening" | "ready" | "sending" | "releasing" | "archiving" | "released" | "archived";
  openingRejected?: true;
  openedProfile?: PairedWorkerOpenedProfile;
  lastInterrupt?: InterruptReceipt;
  sessionId?: string; lastQueueItemId?: string; pending?: PairedWorkerCommand;
}
interface InterruptReceipt { operationId: string; queueItemId: string; stopOutcome: PairedWorkerStopOutcome }
interface CommandReceipt {
  workerId: string; controllerDeviceId: string; bodyHash: string; interrupt?: InterruptReceipt;
  effectOperationId?: string; outcome?: "applied" | "rejected"; queueItemId?: string;
}
interface DeliveryFlight {
  readonly operationId: string;
  readonly controller: AbortController;
  readonly waiters: Set<() => void>;
  readonly promise: Promise<void>;
}

function publicInterrupt(receipt: InterruptReceipt) {
  const outcomes = contract.CollaborationInterruptStopOutcome;
  return { ...receipt, stopOutcome: { stopped: outcomes.STOPPED, not_running: outcomes.NOT_RUNNING, requested: outcomes.REQUESTED,
    unconfirmed: outcomes.UNCONFIRMED }[receipt.stopOutcome] };
}

export function pairedWorkers(store: OperationalStore, goalId?: string) {
  return store.listSettings("service", roster).map(row => ({ worker: row.value as OutgoingPairedWorker, revision: row.revision }))
    .filter(row => goalId === undefined || row.worker.goalId === goalId);
}
export function confirmedPairedDispatch(store: OperationalStore, operationId: string, requiresQueue: boolean) {
  const receipt = store.findSetting<CommandReceipt>("service", receipts, operationId)?.value;
  if (receipt?.outcome !== "applied" || receipt.effectOperationId || requiresQueue && !receipt.queueItemId) return;
  const worker = store.findSetting<OutgoingPairedWorker>("service", roster, receipt.workerId)?.value;
  if (worker?.state === "ready" && worker.sessionId && !worker.openingRejected
    && worker.controllerDeviceId === receipt.controllerDeviceId) return worker;
}
export function activePairedWorkerCount(store: OperationalStore, goalId?: string) {
  return pairedWorkers(store, goalId).filter(({ worker }) => worker.state !== "released" && worker.state !== "archived").length;
}
function acceptsWorkerTools(worker: OutgoingPairedWorker): boolean {
  return worker.state === "ready" || worker.state === "sending" || worker.state === "opening" && worker.pending?.kind === "open";
}
export function assertPairedReportBinding(store: OperationalStore, report: {
  workerId: string; leadSessionId: string; goalId: string; workerSessionId: string; workerLabel: string
}, identity: { deviceId: string; serverId: string; assignmentOperationId: string }) {
  const worker = store.getSetting<OutgoingPairedWorker>("service", roster, report.workerId).value;
  const goal = store.getCollaborationGoal(worker.goalId);
  // The execution host can admit the native turn and forward its report before
  // its command receipt reaches the controller, including across a reconnect.
  const pending = worker.pending;
  const assigned = pending?.operationId === identity.assignmentOperationId
    && (pending.kind === "send" || pending.kind === "interrupt" || pending.kind === "open" && pending.initialTask.length > 0);
  if (!acceptsWorkerTools(worker) || worker.sessionId !== report.workerSessionId || worker.goalId !== report.goalId
    || worker.leadSessionId !== report.leadSessionId || goal.leadSessionId !== worker.leadSessionId || goal.status !== "active"
    || worker.label !== report.workerLabel || worker.deviceId !== identity.deviceId || worker.project.serverId !== identity.serverId
    || !assigned && !store.findSetting("service", worker.workerId, "paired-assignment:" + identity.assignmentOperationId)) {
    throw new AuthorizationError("The paired Worker no longer owns this assignment.");
  }
  return worker;
}

export function pairedReportStillAuthorized(store: OperationalStore, report: Parameters<typeof assertPairedReportBinding>[1], source: unknown): boolean {
  if (!source || typeof source !== "object" || !("deviceId" in source) || typeof source.deviceId !== "string"
    || !("serverId" in source) || typeof source.serverId !== "string" || !("assignmentOperationId" in source) || typeof source.assignmentOperationId !== "string") return false;
  try {
    const worker = assertPairedReportBinding(store, report, { deviceId: source.deviceId, serverId: source.serverId, assignmentOperationId: source.assignmentOperationId });
    originalDeviceControlRelation(store, worker.controllerDeviceId, worker.deviceId, worker);
    const lead = store.getSession(worker.leadSessionId).descriptor;
    return store.getTarget(lead.targetId).revision.toString() === worker.leadProjectRevision
      && (!worker.leadNativeBinding || worker.leadNativeBinding.opaqueRef === lead.binding.opaqueRef
        && (worker.leadNativeBinding.nativeSessionId === undefined || worker.leadNativeBinding.nativeSessionId === lead.binding.nativeSessionId));
  } catch (error) {
    if (error instanceof StoreError || error instanceof DevicePeerAuthorityError) return false;
    throw error;
  }
}
export type WorkerReachability = (worker: OutgoingPairedWorker) => boolean | undefined;

export function publicPairedWorker(store: OperationalStore, { worker, revision }: { worker: OutgoingPairedWorker; revision: bigint }, reachable?: boolean) {
  const { permissionMode, fastMode, partner, ...project } = worker.project;
  const opened = reachable === undefined ? undefined : worker.openedProfile
    ?? store.findSetting<PairedWorkerOpenedProfile>("service", worker.workerId, recoveredProfileKey)?.value;
  const replyAccessBlock = reachable === undefined
    ? contract.ReplyAccessBlockReason.UNSPECIFIED
    : toProtoReplyAccessBlockReason(deviceInboundReplyBlockReason(store, worker.controllerDeviceId, worker.deviceId));
  return create(contract.PairedWorkerSchema, { workerId: worker.workerId, deviceId: worker.deviceId, deviceName: worker.deviceName,
    project: { ...project, targetRevision: { value: BigInt(project.targetRevision) }, backendGeneration: BigInt(project.backendGeneration),
      ...contract.encodeModelSpeed(fastMode ?? false), permissionMode: permissionMode && contract.pairedWorkerPermissionModes[permissionMode],
      ...(partner && { partner: { id: partner.id, profileVersion: BigInt(partner.profileVersion), displayName: partner.displayName } }) },
    label: worker.label, role: worker.role, sessionId: worker.sessionId ?? "", state: worker.state, revision: { value: revision },
    lastQueueItemId: worker.lastQueueItemId ?? "", executionDeviceReachable: reachable, openingRejected: worker.openingRejected,
    lastInterrupt: reachable !== undefined && worker.lastInterrupt ? publicInterrupt(worker.lastInterrupt) : undefined,
    openedProfile: opened && { workingDirectory: opened.workingDirectory, effort: opened.effort,
      ...contract.encodeModelSpeed(opened.fastMode), permissionMode: contract.pairedWorkerPermissionModes[opened.permissionMode] },
    replyAccessBlock });
}

export class PairedWorkerController {
  readonly #flights = new Map<string, DeliveryFlight>();
  readonly #profileReads = new Map<string, Promise<void>>();
  readonly #lifetime = new AbortController();
  readonly #unsubscribe: () => void;
  #reportTimer?: NodeJS.Timeout;
  #readingReports?: Promise<void>;
  constructor(readonly store: OperationalStore, readonly peers: DevicePeerOwner, readonly goals: CollaborationGoalManager,
    readonly readSettings: () => CollaborationSettings, readonly nodeId: string, readonly host: Pick<SessionHost, "enqueueServiceInput">) {
    this.#unsubscribe = peers.onRouteAvailable(deviceId => {
      for (const { worker } of pairedWorkers(store)) {
        if (worker.deviceId !== deviceId) continue;
        if (worker.pending) void this.deliver(worker.workerId, this.#lifetime.signal, true).then(() => {
          if (worker.pending?.kind === "send" || worker.pending?.kind === "interrupt") this.#recoverOpeningProfile(this.store.getSetting<OutgoingPairedWorker>("service", roster, worker.workerId).value);
        }).catch(() => {});
        else this.#recoverOpeningProfile(worker);
      }
      this.#scheduleReports();
    });
    // Older builds stored the original assignment and manual Lead receipt before a watcher existed.
    for (const { worker } of pairedWorkers(store)) {
      if (!acceptsWorkerTools(worker)) continue;
      for (const row of store.listSettingsByKeyPrefix("service", worker.workerId, assignmentPrefix)) {
        if (typeof row.value === "string") this.#trackReport(worker, row.key.slice(assignmentPrefix.length), row.value);
      }
    }
    this.#scheduleReports();
  }
  async close() {
    this.#unsubscribe(); this.#lifetime.abort(); clearTimeout(this.#reportTimer);
    await Promise.allSettled([...this.#flights.values()].map(entry => entry.promise).concat(this.#readingReports ?? [], [...this.#profileReads.values()]));
  }

  captureDesktop(controllerDeviceId: string, desktopDeviceId: string) {
    const route = this.peers.captureBinding(controllerDeviceId, desktopDeviceId, capabilities);
    const connectionId = this.peers.localDesktopRouteConnectionId(route.identity);
    if (!connectionId) throw new AuthorizationError("The managed Desktop route is unavailable.");
    const assertCurrent = () => {
      route.assertCurrent(capabilities);
      if (this.peers.localDesktopRouteConnectionId(route.identity) !== connectionId) throw new AuthorizationError("The managed Desktop route changed.");
    };
    return { connection: this.store.getConnection(connectionId), assertCurrent };
  }

  reachable(controllerDeviceId: string, worker: OutgoingPairedWorker): boolean | undefined {
    if (worker.controllerDeviceId !== controllerDeviceId || worker.state === "released" || worker.state === "archived") return undefined;
    try {
      this.peers.captureBinding(controllerDeviceId, worker.deviceId, capabilities, worker);
      return true;
    } catch (error) {
      if (error instanceof DevicePeerAuthorityError) return error.code === "route_unavailable" ? false : undefined;
      if (error instanceof NotFoundError) return undefined;
      throw error;
    }
  }

  async readGoal(actor: ConnectionRecord, goalId: string, viewerSessionId: string, signal: AbortSignal) {
    const read = () => this.goals.getTreeForSession(goalId, viewerSessionId, worker => this.reachable(actor.deviceId, worker));
    const initial = read();
    if (!initial.pairedWorkers?.some(row => row.executionDeviceReachable)) return initial;
    const workers = pairedWorkers(this.store, goalId).map(row => row.worker)
      .filter(worker => worker.controllerDeviceId === actor.deviceId && worker.leadSessionId === viewerSessionId);
    const activity = await this.#observeWorkerTurns(workers, signal);
    const tree = read();
    for (const row of tree.pairedWorkers ?? []) {
      const observed = activity.get(row.workerId);
      if (observed && observed.sessionId === row.sessionId && row.executionDeviceReachable && observed.current()) {
        row.executionTurnRunning = observed.running;
      }
    }
    return tree;
  }

  /** An owner task-list observation uses the original controller of each Worker. */
  async observeLeadActivity(signal: AbortSignal): Promise<readonly PairedWorkerTurnObservation[]> {
    const workers = pairedWorkers(this.store).map(row => row.worker);
    return [...(await this.#observeWorkerTurns(workers, signal)).values()].filter(observation => observation.running);
  }

  async #observeWorkerTurns(workers: readonly OutgoingPairedWorker[], signal: AbortSignal) {
    type Route = ReturnType<DevicePeerOwner["captureBinding"]>;
    const groups = new Map<string, { route: Route; query: PairedWorkerActivityQuery;
      members: Map<string, () => boolean> }>();
    for (const worker of workers) {
      if (!worker.sessionId || !acceptsWorkerTools(worker)) continue;
      try {
        const assertLead = this.goals.captureLeadForPairedReceipt(worker);
        const route = this.peers.captureBinding(worker.controllerDeviceId, worker.deviceId, capabilities, worker);
        const key = JSON.stringify([worker.goalId, worker.leadSessionId, worker.controllerDeviceId, worker.deviceId,
          worker.relationId, worker.relationRevision, worker.project.serverId]);
        let group = groups.get(key);
        if (!group) {
          group = { route, query: { kind: "turn_activity", executionServerId: worker.project.serverId, goalId: worker.goalId,
            leadSessionId: worker.leadSessionId, workers: [] }, members: new Map() };
          groups.set(key, group);
        }
        group.query.workers.push({ workerId: worker.workerId, sessionId: worker.sessionId });
        group.members.set(worker.workerId, () => {
          if (this.#lifetime.signal.aborted) return false;
          const current = this.store.findSetting<OutgoingPairedWorker>("service", roster, worker.workerId)?.value;
          if (!current || !acceptsWorkerTools(current) || current.sessionId !== worker.sessionId || current.goalId !== worker.goalId
            || current.leadSessionId !== worker.leadSessionId || current.deviceId !== worker.deviceId
            || current.controllerDeviceId !== worker.controllerDeviceId || current.relationId !== worker.relationId
            || current.relationRevision !== worker.relationRevision || current.project.serverId !== worker.project.serverId) return false;
          try { route.assertCurrent(capabilities); assertLead(); return true; }
          catch { return false; }
        });
      } catch { /* Only the original live relation may observe an executing turn. */ }
    }
    const lifetime = AbortSignal.any([signal, this.#lifetime.signal]);
    const observations = new Map<string, PairedWorkerTurnObservation>();
    const pending = groups.values();
    await Promise.all(Array.from({ length: Math.min(groups.size, MAX_CONCURRENT_WORKER_ACTIVITY_QUERIES) }, async () => {
      for (let next = pending.next(); !next.done && !lifetime.aborted; next = pending.next()) {
        const { route, query, members } = next.value;
        const deadline = AbortSignal.any([lifetime, AbortSignal.timeout(2_000)]);
        try {
          const result = pairedWorkerActivityObservation.parse(await this.#invokeWorker(route, contract.HostedAgentPeerMethod.WORKER_SETTLEMENT, query, deadline, 32_000));
          if (deadline.aborted || new Set(result.workers.map(row => row.workerId)).size !== result.workers.length) continue;
          for (const row of result.workers) {
            const current = members.get(row.workerId);
            if (current && query.workers.some(input => input.workerId === row.workerId && input.sessionId === row.sessionId) && current()) {
              observations.set(row.workerId, { ...row, leadSessionId: query.leadSessionId, current });
            }
          }
        } catch { /* Older or disconnected execution hosts do not supply a current reading. */ }
      }
    }));
    lifetime.throwIfAborted();
    return observations;
  }

  async manage(actor: ConnectionRecord, request: contract.ManagePairedWorkerRequest, signal: AbortSignal, assertContext?: () => void,
    source: "owner" | "lead-tool" = "owner") {
    signal = AbortSignal.any([signal, this.#lifetime.signal]);
    const assertCaller = () => {
      assertContext?.(); signal.throwIfAborted();
      this.store.authorizeConnection(actor.id, actor.authKeyDigest);
    };
    assertCaller();
    if (!request.operationId || request.operationId.length > 256 || !request.command.case) throw new StoreError("A Worker operation and command are required.");
    const bodyHash = operationBodyHash(contract.pairedWorkerRequestBody(request));
    const originalReceipt = () => {
      const saved = this.store.findSetting<CommandReceipt>("service", receipts, request.operationId)?.value;
      if (saved && (saved.controllerDeviceId !== actor.deviceId || saved.bodyHash !== bodyHash)) throw new AuthorizationError("The Worker operation already belongs to another request.");
      return saved;
    };
    const receipt = originalReceipt();
    const originalWorker = receipt && this.store.getSetting<OutgoingPairedWorker>("service", roster, receipt.workerId).value;
    const existingWorker = originalWorker ?? (request.command.case === "update"
      ? this.store.findSetting<OutgoingPairedWorker>("service", roster, request.command.value.workerId)?.value
      : undefined);
    const assertLead = existingWorker ? this.goals.captureLeadForPairedReceipt(existingWorker)
      : this.goals.captureLeadForExecutionDevice(request.goalId, request.callerLeadSessionId);
    const assertCurrent = () => { assertCaller(); assertLead(); };
    const directoryOpen = request.command.case === "openInDirectory" ? request.command.value : undefined;
    const reviewed = directoryOpen?.reviewedDirectory;
    const workingDirectory = reviewed?.workingDirectory ?? directoryOpen?.workingDirectory;
    const opening = request.command.case === "open" ? request.command.value : directoryOpen?.open;
    // Older panel clients omit the mode to request Ask. Only the Lead tool delegates
    // selection to the owner preference, and a replay keeps the admitted project.
    const preference = !receipt && opening && source === "lead-tool" ? this.readSettings().defaultWorkerPermissionMode : undefined;
    const preferred = preference === "auto" || preference === "bypassPermissions" ? preference : undefined;
    let defaultMode: contract.PairedWorkerPermission = "ask";
    if (!receipt && (directoryOpen || preferred)) {
      if (directoryOpen) pairedWorkerDirectory.parse(workingDirectory);
      if (reviewed) {
        if (directoryOpen?.workingDirectory) throw new StoreError("Choose only one Worker directory.");
        pairedWorkerDirectoryFingerprint.parse(reviewed.fingerprint);
      }
      const { device, project } = opening ?? {};
      if (!device || !project) throw new StoreError("Choose the execution computer and its project.");
      const available = await listCollaborationExecutionTargets(this.peers, actor, create(contract.ListCollaborationExecutionTargetsRequestSchema, {
        device, goalId: request.goalId, callerLeadSessionId: request.callerLeadSessionId
      }), signal, assertCurrent);
      assertCurrent();
      const selected = available.catalog?.targets.find(target => target.targetId === project.targetId && target.revision?.value === project.targetRevision?.value
        && target.backendId === project.backendId && target.backendGeneration === project.backendGeneration);
      if (directoryOpen && !available.supportsWorkerDirectory || available.catalog?.serverId !== project.serverId || !selected) {
        throw new CollaborationGoalManagerError(contract.PAIRED_WORKER_SELECTION_CHANGED_CODE, "The execution computer cannot confirm this project or directory choice.");
      }
      if (preferred && selected.permissionModes.includes(contract.pairedWorkerPermissionModes[preferred])
        && this.readSettings().defaultWorkerPermissionMode === preferred) {
        defaultMode = preferred;
      }
    }
    const intent = !receipt && request.command.case === "update"
      && (request.command.value.action.case === "interrupt" || request.command.value.action.case === "stop")
      ? await this.#interruptPlan(actor, request, request.command.value, signal) : undefined;
    const workerId = this.store.transaction(() => {
      assertCurrent();
      const saved = originalReceipt();
      if (saved) return saved.workerId;
      const worker = opening ? this.#open(actor, request, opening, defaultMode, workingDirectory, reviewed?.fingerprint)
        : request.command.case === "update" ? this.#update(actor, request, request.command.value, intent) : undefined;
      if (!worker) throw new StoreError("Unknown Worker command.");
      this.store.setSetting("service", receipts, request.operationId, { workerId: worker.workerId, controllerDeviceId: actor.deviceId, bodyHash,
        ...(worker.pending && worker.pending.operationId !== request.operationId && { effectOperationId: worker.pending.operationId }) });
      return worker.workerId;
    });
    const row = () => this.store.getSetting<OutgoingPairedWorker>("service", roster, workerId);
    const pending = row().value.pending;
    if (pending && (pending.operationId === request.operationId || request.command.case === "update" && request.command.value.action.case === "retry")) {
      await this.deliver(workerId, signal, receipt !== undefined || request.command.case === "update" && request.command.value.action.case === "retry", assertCurrent);
    }
    assertCurrent();
    const latest = row(), interrupt = originalReceipt()?.interrupt;
    const workerView = publicPairedWorker(this.store,
      { worker: latest.value, revision: latest.revision }, this.reachable(actor.deviceId, latest.value));
    return create(contract.ManagePairedWorkerResponseSchema, { worker: workerView,
      ...(interrupt && { interruptReceipt: publicInterrupt(interrupt) }),
      replyAccessBlock: workerView.replyAccessBlock });
  }

  operationQueueItemId(operationId: string): string | undefined {
    const saved = this.store.findSetting<CommandReceipt>("service", receipts, operationId)?.value;
    if (!saved) return undefined;
    const effectId = saved.effectOperationId ?? operationId;
    const effect = effectId === operationId ? saved : this.store.findSetting<CommandReceipt>("service", receipts, effectId)?.value;
    return effect?.queueItemId ?? this.store.findSetting<string>("service", saved.workerId, assignmentPrefix + effectId)?.value;
  }

  readOperation(actor: ConnectionRecord, request: contract.GetPairedWorkerOperationRequest) {
    if (!request.operationId || request.operationId.length > 256 || !/^sha256:[0-9a-f]{64}$/u.test(request.requestDigest)) {
      throw new StoreError("An original Worker operation and request digest are required.");
    }
    const missing = () => new NotFoundError("Paired Worker operation", request.operationId);
    const saved = this.store.findSetting<CommandReceipt>("service", receipts, request.operationId)?.value;
    if (!saved || saved.controllerDeviceId !== actor.deviceId || saved.bodyHash !== request.requestDigest) throw missing();
    const worker = this.store.getSetting<OutgoingPairedWorker>("service", roster, saved.workerId).value;
    if (worker.controllerDeviceId !== actor.deviceId || worker.goalId !== request.goalId || worker.leadSessionId !== request.callerLeadSessionId) throw missing();
    this.goals.captureLeadForPairedReceipt(worker);
    try { this.peers.captureBinding(actor.deviceId, worker.deviceId, capabilities, worker); }
    catch (error) {
      // The persisted execution receipt can be read offline while the original grant remains current.
      if (!(error instanceof DevicePeerAuthorityError && error.code === "route_unavailable")) throw new AuthorizationError("The original Worker device authorization changed.");
    }
    const effectId = saved.effectOperationId ?? request.operationId;
    const effect = effectId === request.operationId ? saved : this.store.findSetting<CommandReceipt>("service", receipts, effectId)?.value;
    if (!effect || effect.workerId !== worker.workerId || effect.controllerDeviceId !== actor.deviceId) throw missing();
    // Older confirmed assignments have the execution host's original queue receipt in the binding.
    const queueItemId = effect.queueItemId ?? this.store.findSetting<string>("service", worker.workerId, assignmentPrefix + effectId)?.value;
    const originalOpen = worker.workerId === pairedWorkerId("worker", worker.goalId, actor.deviceId, effectId);
    const state = effect.outcome === "rejected" || originalOpen && worker.openingRejected ? contract.PairedWorkerOperationState.REJECTED
      : effect.outcome === "applied" || queueItemId || effect.interrupt || originalOpen && worker.openedProfile ? contract.PairedWorkerOperationState.APPLIED
      : contract.PairedWorkerOperationState.PENDING;
    return create(contract.GetPairedWorkerOperationResponseSchema, { operationId: request.operationId, workerId: worker.workerId, state,
      queueItemId, ...(effect.interrupt && { interruptReceipt: publicInterrupt(effect.interrupt) }) });
  }

  forward(actor: ConnectionRecord, request: contract.ForwardPairedWorkerToolRequest, signal: AbortSignal, host: SessionHost,
    read: (tool: string, args: Record<string, unknown>, workerId: string, leadId: string) => unknown) {
    const worker = this.store.getSetting<OutgoingPairedWorker>("service", roster, request.workerId).value;
    if (worker.deviceId !== actor.deviceId || worker.sessionId !== request.workerSessionId || worker.project.serverId !== request.executionServerId
      || worker.goalId !== request.goalId || worker.leadSessionId !== request.leadSessionId || !acceptsWorkerTools(worker)
      || request.argumentsJson.length > 192_000) throw new AuthorizationError("This device does not own the original Worker.");
    const lead = this.goals.captureLeadForPairedReceipt(worker);
    const route = this.peers.captureBinding(worker.controllerDeviceId, worker.deviceId, capabilities);
    const current = () => {
      signal.throwIfAborted(); lead(); route.assertCurrent(capabilities);
      if (route.identity.relationId !== worker.relationId || route.identity.relationRevision.toString() !== worker.relationRevision
        || this.store.getTarget(this.store.getCollaborationGoal(worker.goalId).targetId).revision.toString() !== worker.leadProjectRevision) throw new AuthorizationError("The original Worker route changed.");
    };
    current();
    const args: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(request.argumentsJson));
    if (!args || typeof args !== "object" || Array.isArray(args) || !("worker_id" in args) || args.worker_id !== worker.workerId) {
      throw new AuthorizationError("A Worker can forward only its own tools.");
    }
    const response = (result: unknown) => {
      current();
      const bytes = new TextEncoder().encode(JSON.stringify(result));
      if (bytes.length > 256_000) throw new StoreError("The Lead response exceeds the Worker limit.");
      return create(contract.ForwardPairedWorkerToolResponseSchema, { resultJson: bytes,
        ...(request.tool === "send_to_lead" && { reportReceiptId: pairedWorkerReportReceiptId(request, bytes) }) });
    };
    if (request.tool === "send_to_lead") {
      if (Object.keys(args).some(key => key !== "worker_id" && key !== "message") || !("message" in args) || typeof args.message !== "string"
        || !args.message.trim() || args.message.length > 32_000 || !/^[a-f0-9]{64}$/u.test(request.requestId)) throw new StoreError("Invalid Worker report.");
      const operationId = pairedWorkerId("paired-report", worker.workerId, request.requestId);
      const { queueItemId, steerFallbackReason } = this.#enqueueReport(host, worker, request.assignmentOperationId, operationId, args.message, current, request);
      const receipt = { worker_id: worker.workerId, lead_session_id: worker.leadSessionId, queue_item_id: queueItemId };
      return request.requestSameTurn
        ? collaborationInputDelivery(this.store, queueItemId, current, host.currentQueueDrain(worker.leadSessionId)).then(delivery =>
          response({ ...receipt, delivery, ...(delivery === "queue" && steerFallbackReason && { steer_fallback_reason: steerFallbackReason }) }))
        : response(receipt);
    }
    if (request.requestSameTurn || !["read_lead_history", "lead_status", "read_lead"].includes(request.tool)) throw new AuthorizationError("Only original Lead reads are available.");
    return response(read(request.tool, args as Record<string, unknown>, worker.workerId, worker.leadSessionId));
  }

  #enqueueReport(host: Pick<SessionHost, "enqueueServiceInput">, worker: OutgoingPairedWorker, assignmentOperationId: string,
    operationId: string, body: string, assertRoute: () => void, request?: contract.ForwardPairedWorkerToolRequest) {
    const sameTurn = request?.requestSameTurn ?? false;
    const report = { workerId: worker.workerId, goalId: worker.goalId, leadSessionId: worker.leadSessionId, workerSessionId: worker.sessionId!,
      workerLabel: worker.label, body };
    const identity = { deviceId: worker.deviceId, serverId: worker.project.serverId, assignmentOperationId };
    const check = () => { assertRoute(); assertPairedReportBinding(this.store, report, identity); };
    check();
    try {
      return host.enqueueServiceInput({ operationId, sessionId: worker.leadSessionId, source: "system", originSessionId: report.workerSessionId,
        pairedWorkerReport: identity, collaborationReportOrigin: report, prompt: { text: `[From ${worker.label}]\n${body}`, files: [], images: [], mentions: [], disposition: "prompt" },
        ...(sameTurn && { workerReportDelivery: "steer" }),
        onAdmitted: (store, receipt) => {
          check();
          if (sameTurn) store.recordWorkerReportDispatch(receipt.queueItemId, null);
          store.deleteSetting("service", awaitingReports, reportKey(worker.workerId, assignmentOperationId));
        }
      }).value;
    } catch (error) {
      if (!request) throw error;
      // Confirm refusal only for an authorized original assignment without a committed admission.
      check();
      const admission = this.store.findOperation(operationId);
      if (admission && (admission.kind !== "service_send_input" || admission.completionMode !== "transactional"
        || admission.status !== "failed")) throw error;
      throw new ConnectError("The Lead did not accept this report.", Code.FailedPrecondition, undefined, [{
        desc: contract.ErrorInfoSchema, value: create(contract.ErrorInfoSchema, { code: pairedWorkerReportNotAdmitted,
          diagnosticId: pairedWorkerReportRejectionId(request) })
      }]);
    }
  }

  #trackReport(worker: OutgoingPairedWorker, operationId: string, queueItemId: string) {
    if (!worker.sessionId || this.store.hasPairedWorkerReport(worker.leadSessionId, worker.workerId, operationId)) return;
    const key = reportKey(worker.workerId, operationId);
    if (this.store.findSetting("service", awaitingReports, key)) return;
    const query: PairedWorkerSettlementQuery = { workerId: worker.workerId, goalId: worker.goalId, leadSessionId: worker.leadSessionId,
      executionServerId: worker.project.serverId, sessionId: worker.sessionId, operationId, queueItemId };
    this.store.setSetting("service", awaitingReports, key, query);
  }

  #scheduleReports(delay = 0) {
    if (this.#lifetime.signal.aborted || this.#readingReports) return;
    clearTimeout(this.#reportTimer);
    this.#reportTimer = setTimeout(() => {
      const rows = this.store.listSettings("service", awaitingReports);
      if (!rows.length) return;
      const grouped = new Map<string, PairedWorkerSettlementQuery[]>();
      for (const row of rows) {
        const query = row.value as PairedWorkerSettlementQuery;
        const group = grouped.get(query.workerId);
        if (group) group.push(query); else grouped.set(query.workerId, [query]);
      }
      this.#readingReports = Promise.allSettled([...grouped.values()].map(async assignments => {
        for (const query of assignments) {
          if (this.#lifetime.signal.aborted) break;
          await this.#readReport(query).catch(() => {});
        }
      })).then(() => {}).finally(() => { this.#readingReports = undefined; this.#scheduleReports(2_000); });
    }, delay);
    this.#reportTimer.unref();
  }

  async #readReport(query: PairedWorkerSettlementQuery) {
    const worker = this.store.getSetting<OutgoingPairedWorker>("service", roster, query.workerId).value;
    const key = reportKey(query.workerId, query.operationId);
    if (worker.state === "released" || worker.state === "archived" || this.store.getCollaborationGoal(worker.goalId).status !== "active"
      || this.store.hasPairedWorkerReport(worker.leadSessionId, query.workerId, query.operationId)) {
      this.store.deleteSetting("service", awaitingReports, key); return;
    }
    if (!acceptsWorkerTools(worker) || !this.store.findSetting("service", awaitingReports, key)) return;
    const assertLead = this.goals.captureLeadForPairedReceipt(worker);
    const route = this.peers.captureBinding(worker.controllerDeviceId, worker.deviceId, capabilities);
    const signal = AbortSignal.any([this.#lifetime.signal, AbortSignal.timeout(15_000)]);
    const check = () => {
      signal.throwIfAborted(); assertLead(); route.assertCurrent(capabilities);
      const current = this.store.getSetting<OutgoingPairedWorker>("service", roster, worker.workerId).value;
      if (!acceptsWorkerTools(current) || route.identity.relationId !== worker.relationId || route.identity.relationRevision.toString() !== worker.relationRevision
        || this.store.getTarget(this.store.getCollaborationGoal(worker.goalId).targetId).revision.toString() !== worker.leadProjectRevision
        || this.store.getSetting("service", worker.workerId, assignmentPrefix + query.operationId).value !== query.queueItemId) {
        throw new AuthorizationError("The original Worker report authority changed.");
      }
    };
    check();
    const value = await this.#invokeWorker(route, contract.HostedAgentPeerMethod.WORKER_SETTLEMENT, query, signal, 64_000);
    check();
    if (value === undefined || !this.store.findSetting("service", awaitingReports, key)) return;
    const response = pairedWorkerSettlement.parse(value);
    if (response.workerId !== query.workerId || response.queueItemId !== query.queueItemId || response.operationId !== query.operationId
      || response.sessionId !== query.sessionId || response.goalId !== query.goalId || response.leadSessionId !== query.leadSessionId
      || response.executionServerId !== query.executionServerId) throw new StoreError("The executing Worker returned a different assignment.");
    // A native manual call with an unknown receipt stays fenced until its original Lead operation is observed.
    if (response.state === "pending" || response.state === "manual") return;
    const body = response.state === "reply" ? response.body : {
      removed: "The assignment was withdrawn on the executing computer.",
      changed: "Local input changed the assigned turn on the executing computer.",
      failed: "The assigned turn ended unsuccessfully on the executing computer.",
      no_reply: "The assigned turn ended without a public final reply."
    }[response.state];
    this.#enqueueReport(this.host, worker, query.operationId, key, body, check);
  }

  #open(actor: ConnectionRecord, request: contract.ManagePairedWorkerRequest, open: contract.OpenPairedWorker,
    defaultMode: contract.PairedWorkerPermission, workingDirectory?: string, directoryFingerprint?: string): OutgoingPairedWorker {
    const goal = this.store.getCollaborationGoal(request.goalId), project = open.project;
    if (!project || !open.device) throw new StoreError("The selected execution project is missing.");
    const leadProject = this.store.getTarget(goal.targetId);
    if (leadProject.descriptor.remoteWorkspace?.kind === "ssh" || this.store.getSession(goal.leadSessionId).descriptor.remoteWorkspace?.kind === "ssh") {
      throw new AuthorizationError("A Lead running on an SSH host cannot place a Worker on another computer.");
    }
    const identity = fromProtoRouteIdentity(open.device);
    try { this.peers.capture(actor, identity, capabilities).assertCurrent(capabilities); }
    catch (error) {
      if (error instanceof DevicePeerAuthorityError) {
        throw new CollaborationGoalManagerError(
          error.code === "access_revoked" ? "DEVICE_LINK_ACCESS_REVOKED" : contract.PAIRED_WORKER_SELECTION_CHANGED_CODE,
          error.message
        );
      }
      throw error;
    }
    const local = this.store.listCollaborationWorkers({ includeArchived: true }), paired = pairedWorkers(this.store);
    assertPairedWorkerLabelAvailable(goal.id, open.label, paired);
    this.store.prepareCollaborationWorkerLabel(goal.id, open.label);
    if (open.expectedGoalRevision?.value !== goal.revision) throw new RevisionConflictError("Paired Worker Goal", goal.id, open.expectedGoalRevision?.value ?? 0n, goal.revision);
    const occupied = local.filter(worker => !worker.runtimeReleased && worker.status !== "archived" && worker.status !== "stopped").length + activePairedWorkerCount(this.store);
    const hardLimit = this.readSettings().workerHardLimit;
    if (occupied >= hardLimit) throw new WorkerHardLimitError(hardLimit, occupied);
    const team = local.filter(worker => worker.goalId === goal.id && worker.status !== "archived");
    const other = paired.filter(({ worker }) => worker.goalId === goal.id && worker.state !== "archived" && worker.state !== "released" && !worker.openingRejected);
    if (goal.maximumWorkers !== undefined && team.length + other.length >= goal.maximumWorkers) throw new StoreError("The Goal reached its worker limit.");
    const mode = project.permissionMode === undefined ? defaultMode : contract.pairedWorkerPermission(project.permissionMode);
    const speed = contract.decodeModelSpeed(project);
    let partner: PairedWorkerProject["partner"];
    if (project.partner) {
      if (new TaskShareStore(this.store).list().some(share => share.status === "active" && share.sessionId === goal.leadSessionId)) {
        throw new AuthorizationError("A shared Lead cannot admit a Partner Worker with private resources.");
      }
      const profileVersion = Number(project.partner.profileVersion);
      if (!Number.isSafeInteger(profileVersion) || profileVersion < 1) {
        throw new StoreError("The selected Partner version is invalid.");
      }
      partner = { id: project.partner.id, profileVersion, displayName: project.partner.displayName.trim() };
    }
    const selected = pairedWorkerProject.parse({ serverId: project.serverId, targetId: project.targetId, backendId: project.backendId,
      ...(workingDirectory !== undefined && { workingDirectory }),
      ...(directoryFingerprint !== undefined && { directoryFingerprint }),
      ...(project.effort !== undefined ? { effort: project.effort } : {}), ...(speed && { fastMode: speed }), ...(mode !== "ask" && { permissionMode: mode }),
      ...(partner && { partner }),
      providerId: project.providerId, modelId: project.modelId, targetRevision: project.targetRevision?.value.toString(), backendGeneration: Number(project.backendGeneration) });
    const id = pairedWorkerId("worker", goal.id, actor.deviceId, request.operationId);
    const command = pairedWorkerCommand.parse({ kind: "open", goalId: goal.id, workerId: id, operationId: request.operationId,
      executionServerId: selected.serverId, leadSessionId: goal.leadSessionId, project: selected, label: open.label, role: open.role, initialTask: open.initialTask });
    const { opaqueRef, nativeSessionId } = this.store.getSession(goal.leadSessionId).descriptor.binding;
    const worker: OutgoingPairedWorker = { workerId: id, goalId: goal.id, leadSessionId: goal.leadSessionId, controllerDeviceId: actor.deviceId,
      source: { deviceName: this.store.getDevice(actor.deviceId).name.slice(0, 200), leadTitle: this.store.getSession(goal.leadSessionId).descriptor.title.slice(0, 200) },
      leadNativeBinding: { opaqueRef, ...(nativeSessionId === undefined ? {} : { nativeSessionId }) },
      leadProjectRevision: leadProject.revision.toString(), deviceId: identity.targetDeviceId,
      deviceName: this.store.getDevice(identity.targetDeviceId).name, relationId: identity.relationId,
      relationRevision: identity.relationRevision.toString(), project: selected, label: open.label.trim(), role: open.role.trim(),
      state: "opening", sessionId: pairedSessionId(this.nodeId, actor.deviceId, id), pending: command };
    this.store.touchCollaborationGoal(goal.id, goal.leadSessionId, goal.revision);
    if (partner && !this.store.findSetting("session", goal.leadSessionId, PRIVATE_WORKER_RESOURCES_KEY)) {
      this.store.setSetting("session", goal.leadSessionId, PRIVATE_WORKER_RESOURCES_KEY, true);
    }
    this.store.setSetting("service", roster, id, worker); return worker;
  }

  async #interruptPlan(actor: ConnectionRecord, request: contract.ManagePairedWorkerRequest, update: contract.PairedWorkerAction, signal: AbortSignal) {
    const row = this.store.getSetting<OutgoingPairedWorker>("service", roster, update.workerId), worker = row.value;
    if (worker.controllerDeviceId !== actor.deviceId || worker.goalId !== request.goalId || worker.leadSessionId !== request.callerLeadSessionId) {
      throw new AuthorizationError("Only the original Lead device can interrupt this Worker.");
    }
    if (row.revision !== update.expectedRevision?.value) throw new RevisionConflictError("Paired Worker", worker.workerId, update.expectedRevision?.value ?? 0n, row.revision);
    if (!worker.sessionId || worker.state !== "ready" || worker.pending) {
      throw new StoreError("Refresh the original Worker before interrupting an assignment.");
    }
    const lead = this.goals.captureLeadForPairedReceipt(worker);
    const route = this.peers.captureBinding(actor.deviceId, worker.deviceId, capabilities, worker);
    const result = await this.#invokeWorker(route, contract.HostedAgentPeerMethod.WORKER_SETTLEMENT, { kind: "interrupt_target",
      goalId: worker.goalId, leadSessionId: worker.leadSessionId, workerId: worker.workerId, sessionId: worker.sessionId,
      executionServerId: worker.project.serverId }, AbortSignal.any([signal, this.#lifetime.signal, AbortSignal.timeout(5_000)]), 4_096);
    route.assertCurrent(capabilities); lead(); signal.throwIfAborted();
    const observed = pairedWorkerInterruptPlan.safeParse(result);
    if (!observed.success) throw new StoreError("The executing Worker could not confirm support for interrupting its original assignment.");
    const { target } = observed.data;
    if (target && this.store.findSetting("service", worker.workerId, assignmentPrefix + target.assignmentOperationId)?.value !== target.queueItemId) {
      throw new AuthorizationError("The observed turn is not the Lead's confirmed assignment.");
    }
    return observed.data;
  }

  #update(actor: ConnectionRecord, request: contract.ManagePairedWorkerRequest, update: contract.PairedWorkerAction, interrupt?: PairedWorkerInterruptPlan) {
    const row = this.store.getSetting<OutgoingPairedWorker>("service", roster, update.workerId), worker = row.value;
    if (worker.controllerDeviceId !== actor.deviceId || worker.goalId !== request.goalId || worker.leadSessionId !== request.callerLeadSessionId) {
      throw new AuthorizationError("This device does not own the original Worker.");
    }
    if (row.revision !== update.expectedRevision?.value) throw new RevisionConflictError("Paired Worker", worker.workerId, update.expectedRevision?.value ?? 0n, row.revision);
    const action = update.action;
    if (action.case === "retry" && action.value && worker.pending) return worker;
    const ending = action.case === "release" || action.case === "archive";
    if (!worker.sessionId || (ending ? !["ready", "opening", "sending"].includes(worker.state) : worker.state !== "ready" || worker.pending)) {
      throw new StoreError("The original Worker command requires confirmation.");
    }
    if (!action.case || action.case === "retry" || !action.value) throw new StoreError("Invalid Worker command.");
    const command = pairedWorkerCommand.parse({ kind: action.case, workerId: worker.workerId, goalId: worker.goalId, leadSessionId: worker.leadSessionId,
      sessionId: worker.sessionId, executionServerId: worker.project.serverId, operationId: request.operationId,
      ...(action.case === "send" || action.case === "interrupt" ? { message: action.value } : {}), ...(interrupt && { plan: interrupt }) });
    const next: OutgoingPairedWorker = { ...worker, pending: command, state: action.case === "release" ? "releasing" : action.case === "archive" ? "archiving" : "sending" };
    this.store.setSetting("service", roster, worker.workerId, next); return next;
  }

  async deliver(workerId: string, signal: AbortSignal, readReceiptFirst = false, assertCaller: () => void = () => {}): Promise<void> {
    const assertWaiter = () => { signal.throwIfAborted(); assertCaller(); };
    assertWaiter();
    const operationId = this.store.getSetting<OutgoingPairedWorker>("service", roster, workerId).value.pending?.operationId;
    if (!operationId) return;
    let flight = this.#flights.get(workerId);
    if (flight?.operationId !== operationId || flight.controller.signal.aborted) {
      const controller = new AbortController(), waiters = new Set<() => void>();
      const assertWaiters = () => {
        for (const waiter of waiters) {
          try { waiter(); return; } catch { /* Another waiter may still own this command. */ }
        }
        throw new AuthorizationError("No live caller owns the pending Worker command.");
      };
      const promise = (flight?.promise ?? Promise.resolve()).catch(() => {})
        .then(() => this.#dispatch(workerId, operationId, controller.signal, readReceiptFirst, assertWaiters))
        .finally(() => { if (this.#flights.get(workerId)?.promise === promise) this.#flights.delete(workerId); });
      flight = { operationId, controller, waiters, promise };
      this.#flights.set(workerId, flight);
    }
    const active = flight;
    await new Promise<void>((resolve, reject) => {
      const detach = () => {
        signal.removeEventListener("abort", abort);
        if (active.waiters.delete(assertWaiter) && active.waiters.size === 0) active.controller.abort();
      };
      const abort = () => { detach(); reject(signal.reason); };
      active.waiters.add(assertWaiter);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      void active.promise.then(() => {
        try { assertWaiter(); resolve(); } catch (error) { reject(error); }
      }, reject).finally(detach);
    });
  }
  async #invokeWorker(route: ReturnType<DevicePeerOwner["captureBinding"]>, method: contract.HostedAgentPeerMethod.WORKER_COMMAND | contract.HostedAgentPeerMethod.WORKER_SETTLEMENT,
    request: PairedWorkerCommand | PairedWorkerSettlementQuery | PairedWorkerActivityQuery | PairedWorkerInterruptQuery | PairedWorkerBoundProfileQuery | { kind: "command_receipt" | "open_profile"; command: PairedWorkerCommand }, signal: AbortSignal, maximumBytes: number, workerSource?: WorkerSourceLabels): Promise<unknown> {
    const observation = method === contract.HostedAgentPeerMethod.WORKER_SETTLEMENT;
    const result = await this.peers.dispatch(route, { action: "invokeHostedAgent", capability: "collaboration_workers", effectKind: observation ? "read_only" : "side_effect", signal,
      payload: create(contract.DevicePeerCommandSchema, { capability: contract.DevicePeerCapabilityKind.COLLABORATION_WORKERS,
        effect: observation ? contract.DevicePeerEffectKind.READ_ONLY : contract.DevicePeerEffectKind.SIDE_EFFECT,
        action: { case: "invokeHostedAgent", value: { method, requestBytes: new TextEncoder().encode(JSON.stringify(request)), workerSource } } }) });
    if (result.outcome !== "completed") return undefined;
    const payload = result.value as { case?: unknown; value?: unknown } | undefined;
    if (payload?.case !== "hostedAgent" || !isMessage(payload.value, contract.DevicePeerHostedAgentResultSchema)
      || payload.value.responseBytes.byteLength > maximumBytes) throw new StoreError("Invalid executing Worker receipt.");
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload.value.responseBytes)) as unknown;
  }

  async #openingProfile(authority: ReturnType<DevicePeerOwner["captureBinding"]>, command: PairedWorkerCommand,
    receipt: PairedWorkerReceipt, signal: AbortSignal): Promise<PairedWorkerOpenedProfile | undefined> {
    if (command.kind !== "open" || receipt.state !== "ready") return;
    // Older executors keep their v1 command and receipt. This separate observation
    // cannot create a Session, enqueue an assignment, or invalidate their receipt.
    const observed = await this.#invokeWorker(authority, contract.HostedAgentPeerMethod.WORKER_SETTLEMENT,
      { kind: "open_profile", command }, AbortSignal.any([signal, AbortSignal.timeout(3_000)]), 160_000).catch(() => undefined);
    const result = pairedWorkerOpenProfileObservation.safeParse(observed);
    if (result.success && operationBodyHash(result.data.receipt) === operationBodyHash(receipt)) return result.data.profile;
  }

  #recoverOpeningProfile(worker: OutgoingPairedWorker) {
    const sessionId = worker.sessionId;
    if (worker.state !== "ready" || !sessionId || worker.openedProfile || this.#profileReads.has(worker.workerId)
      || this.store.findSetting("service", worker.workerId, recoveredProfileKey)) return;
    const read = async () => {
      const assertLead = this.goals.captureLeadForPairedReceipt(worker);
      const authority = this.peers.captureBinding(worker.controllerDeviceId, worker.deviceId, capabilities, worker);
      const signal = AbortSignal.any([this.#lifetime.signal, AbortSignal.timeout(15_000)]);
      const value = await this.#invokeWorker(authority, contract.HostedAgentPeerMethod.WORKER_SETTLEMENT, {
        kind: "bound_profile", sessionId, workerId: worker.workerId, goalId: worker.goalId, leadSessionId: worker.leadSessionId,
        executionServerId: worker.project.serverId
      }, signal, 160_000);
      signal.throwIfAborted(); assertLead(); authority.assertCurrent(capabilities);
      const result = pairedWorkerOpenProfileObservation.safeParse(value);
      if (!result.success || !result.data.profile) return;
      const { receipt, profile } = result.data;
      const latest = this.store.getSetting<OutgoingPairedWorker>("service", roster, worker.workerId).value;
      if (!acceptsWorkerTools(latest) || latest.sessionId !== sessionId || receipt.state !== "ready" || receipt.sessionId !== sessionId
        || receipt.workerId !== worker.workerId || pairedWorkerId("worker", worker.goalId, worker.controllerDeviceId, receipt.operationId) !== worker.workerId
        || this.store.findSetting("service", worker.workerId, assignmentPrefix + receipt.operationId)?.value !== receipt.queueItemId) return;
      // Receipt recovery is a private read. Editing the roster would invalidate the Lead's command revision.
      this.store.setSetting("service", worker.workerId, recoveredProfileKey, profile);
    };
    const pending = read().catch(() => {}).finally(() => { this.#profileReads.delete(worker.workerId); });
    this.#profileReads.set(worker.workerId, pending);
  }

  async #dispatch(workerId: string, operationId: string, signal: AbortSignal, readReceiptFirst: boolean, assertCaller: () => void) {
    const row = this.store.getSetting<OutgoingPairedWorker>("service", roster, workerId), worker = row.value, command = worker.pending;
    if (command?.operationId !== operationId) return;
    const assertReceipt = this.goals.captureLeadForPairedReceipt(worker);
    const authority = this.peers.captureBinding(worker.controllerDeviceId, worker.deviceId, capabilities);
    if (authority.identity.relationId !== worker.relationId || authority.identity.relationRevision.toString() !== worker.relationRevision) {
      throw new AuthorizationError("The original Worker device authorization changed.");
    }
    const combined = AbortSignal.any([signal, this.#lifetime.signal, AbortSignal.timeout(60_000)]);
    const check = () => { combined.throwIfAborted(); assertCaller(); assertReceipt(); authority.assertCurrent(capabilities); };
    check();
    let ack;
    if (readReceiptFirst) {
      const observed = await this.#invokeWorker(authority, contract.HostedAgentPeerMethod.WORKER_SETTLEMENT, { kind: "command_receipt", command }, combined, 4_096);
      check();
      if (observed === undefined) return;
      ack = pairedWorkerReceiptObservation.parse(observed).receipt;
    }
    if (!ack) {
      const assertLead = command.kind === "open"
        ? this.goals.captureLeadForExecutionDevice(worker.goalId, worker.leadSessionId)
        : this.goals.captureLeadForPairedReceipt(worker);
      check();
      const value = await this.#invokeWorker(authority, contract.HostedAgentPeerMethod.WORKER_COMMAND, command, combined, 4_096, command.kind === "open" ? worker.source : undefined);
      assertLead(); check();
      if (value === undefined) return;
      ack = pairedWorkerReceipt.parse(value);
    }
    const rejectedOpening = command.kind === "open" && ack.state === "released" && ack.queueItemId === undefined;
    const expectsStopOutcome = command.kind === "interrupt" || command.kind === "stop";
    if (ack.workerId !== workerId || ack.operationId !== command.operationId || worker.sessionId && ack.sessionId !== worker.sessionId
      || expectsStopOutcome !== (ack.stopOutcome !== undefined)
      || command.kind === "stop" && ack.queueItemId !== undefined
      || !rejectedOpening && (ack.state !== (command.kind === "release" ? "released" : command.kind === "archive" ? "archived" : "ready")
        || (command.kind === "send" || command.kind === "interrupt" || command.kind === "open" && command.initialTask) && !ack.queueItemId)) throw new StoreError("The executing Worker returned a different receipt.");
    const openedProfile = await this.#openingProfile(authority, command, ack, combined);
    check();
    this.store.transaction(() => {
      check();
      const current = this.store.getSetting<OutgoingPairedWorker>("service", roster, workerId);
      if (current.revision !== row.revision) throw new StoreError("The pending Worker command changed during delivery.");
      const { pending: _pending, lastInterrupt, ...confirmed } = current.value;
      const interrupt: InterruptReceipt | undefined = ack.stopOutcome && (ack.queueItemId || command.kind === "stop")
        ? { operationId: command.operationId, queueItemId: ack.queueItemId ?? "", stopOutcome: ack.stopOutcome } : undefined;
      const saved = this.store.getSetting<CommandReceipt>("service", receipts, command.operationId).value;
      this.store.setSetting("service", receipts, command.operationId, { ...saved, outcome: rejectedOpening ? "rejected" : "applied",
        ...(ack.queueItemId && { queueItemId: ack.queueItemId }), ...(interrupt && { interrupt }) });
      this.store.setSetting("service", roster, workerId, { ...confirmed, state: ack.state, sessionId: ack.sessionId,
        ...(interrupt ? { lastInterrupt: interrupt } : !ack.queueItemId && lastInterrupt ? { lastInterrupt } : {}),
        ...(openedProfile ? { openedProfile } : {}),
        ...(rejectedOpening ? { openingRejected: true } : {}),
        ...(ack.queueItemId ? { lastQueueItemId: ack.queueItemId } : {}) });
      if (ack.queueItemId) {
        this.store.setSetting("service", workerId, assignmentPrefix + command.operationId, ack.queueItemId);
        this.#trackReport(worker, command.operationId, ack.queueItemId);
      }
    });
    this.#scheduleReports();
  }

  /**
   * Retires active paired Workers owned by `actor` when ending a Goal:
   * first confirms any pending in-flight operation (preserving original receipts),
   * stops running turns in order (`stop`), then archives each Worker so remote
   * runtimes close cleanly. Fails closed on peer offline, revocation, foreign
   * controller ownership, or unconfirmed shutdown without erasing receipts.
   */
  async retireGoalWorkers(
    actor: ConnectionRecord,
    input: {
      readonly operationId: string;
      readonly goalId: string;
      readonly callerLeadSessionId: string;
      readonly stopBeforeArchive: boolean;
      readonly signal?: AbortSignal;
    },
    assertCaller?: () => void
  ): Promise<void> {
    const signal = input.signal ? AbortSignal.any([input.signal, this.#lifetime.signal]) : this.#lifetime.signal;
    const active = pairedWorkers(this.store, input.goalId)
      .filter(({ worker }) => worker.state !== "released" && worker.state !== "archived")
      .sort((a, b) => a.worker.workerId.localeCompare(b.worker.workerId, "en"));
    for (const { worker } of active) {
      if (worker.controllerDeviceId !== actor.deviceId || worker.leadSessionId !== input.callerLeadSessionId) {
        throw new StoreError("Release or archive the paired Workers before ending their Goal.");
      }
    }
    for (const initial of active) {
      signal.throwIfAborted();
      assertCaller?.();
      let row = this.store.getSetting<OutgoingPairedWorker>("service", roster, initial.worker.workerId);
      if (row.value.state === "released" || row.value.state === "archived") continue;
      if (row.value.pending) {
        await this.deliver(row.value.workerId, signal, true, assertCaller);
        row = this.store.getSetting<OutgoingPairedWorker>("service", roster, initial.worker.workerId);
        if (row.value.state === "released" || row.value.state === "archived") continue;
        if (row.value.pending || row.value.state !== "ready") {
          throw new StoreError("Confirm the pending paired Worker command before ending the Goal.");
        }
      }
      if (input.stopBeforeArchive && row.value.state === "ready") {
        const stopOpId = pairedWorkerId("goal-stop-paired", input.operationId, row.value.workerId);
        await this.manage(actor, create(contract.ManagePairedWorkerRequestSchema, {
          goalId: input.goalId,
          callerLeadSessionId: input.callerLeadSessionId,
          operationId: stopOpId,
          command: {
            case: "update",
            value: {
              workerId: row.value.workerId,
              expectedRevision: { value: row.revision },
              action: { case: "stop", value: true }
            }
          }
        }), signal, assertCaller);
        row = this.store.getSetting<OutgoingPairedWorker>("service", roster, initial.worker.workerId);
      }
      if (row.value.state !== "released" && row.value.state !== "archived") {
        const archiveOpId = pairedWorkerId("goal-archive-paired", input.operationId, row.value.workerId);
        const archived = await this.manage(actor, create(contract.ManagePairedWorkerRequestSchema, {
          goalId: input.goalId,
          callerLeadSessionId: input.callerLeadSessionId,
          operationId: archiveOpId,
          command: {
            case: "update",
            value: {
              workerId: row.value.workerId,
              expectedRevision: { value: row.revision },
              action: { case: "archive", value: true }
            }
          }
        }), signal, assertCaller);
        if (archived.worker?.state !== "archived") {
          throw new StoreError("The paired Worker could not confirm shutdown before ending the Goal.");
        }
      }
    }
  }
}
