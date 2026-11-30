import { create, isMessage, toBinary } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import { AuthorizationError, operationBodyHash, RevisionConflictError, StoreError, type ConnectionRecord, type OperationalStore } from "@joko/store";
import type { CollaborationSettings } from "@joko/runtime-governance";
import type { SessionHost } from "./session-host.js";
import type { CollaborationGoalManager } from "./collaboration-goal-manager.js";
import { fromProtoRouteIdentity } from "./device-peer-connect-service.js";
import type { DevicePeerOwner } from "./device-peer-owner.js";
import { pairedSessionId, pairedWorkerCommand, pairedWorkerId, pairedWorkerProject, pairedWorkerReceipt, pairedWorkerReceiptObservation, pairedWorkerSettlement,
  type PairedWorkerCommand, type PairedWorkerProject, type PairedWorkerSettlementQuery } from "./paired-worker-execution.js";

const roster = "paired-collaboration-workers-v1";
const receipts = "paired-collaboration-operations-v1";
const awaitingReports = "paired-worker-awaiting-reports-v1";
const assignmentPrefix = "paired-assignment:";
const reportKey = (workerId: string, operationId: string) => pairedWorkerId("paired-auto-report", workerId, operationId);
const capabilities = ["collaboration_workers", "native_agents", "files", "process"] as const;
export interface OutgoingPairedWorker {
  workerId: string; goalId: string; leadSessionId: string; controllerDeviceId: string; deviceId: string; deviceName: string;
  relationId: string; relationRevision: string; project: PairedWorkerProject; leadProjectRevision: string;
  leadNativeBinding?: { opaqueRef: string; nativeSessionId?: string };
  label: string; role: string; state: "opening" | "ready" | "sending" | "releasing" | "archiving" | "released" | "archived";
  openingRejected?: true;
  sessionId?: string; lastQueueItemId?: string; pending?: PairedWorkerCommand;
}
interface CommandReceipt { workerId: string; controllerDeviceId: string; bodyHash: string }

export function pairedWorkers(store: OperationalStore, goalId?: string) {
  return store.listSettings("service", roster).map(row => ({ worker: row.value as OutgoingPairedWorker, revision: row.revision }))
    .filter(row => goalId === undefined || row.worker.goalId === goalId);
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
    && (pending.kind === "send" || pending.kind === "open" && pending.initialTask.length > 0);
  if (!acceptsWorkerTools(worker) || worker.sessionId !== report.workerSessionId || worker.goalId !== report.goalId
    || worker.leadSessionId !== report.leadSessionId || goal.leadSessionId !== worker.leadSessionId || goal.status !== "active"
    || worker.label !== report.workerLabel || worker.deviceId !== identity.deviceId || worker.project.serverId !== identity.serverId
    || !assigned && !store.findSetting("service", worker.workerId, "paired-assignment:" + identity.assignmentOperationId)) {
    throw new AuthorizationError("The paired Worker no longer owns this assignment.");
  }
}
export function publicPairedWorker({ worker, revision }: { worker: OutgoingPairedWorker; revision: bigint }) {
  const project = worker.project;
  return create(contract.PairedWorkerSchema, { workerId: worker.workerId, deviceId: worker.deviceId, deviceName: worker.deviceName,
    project: { ...project, targetRevision: { value: BigInt(project.targetRevision) }, backendGeneration: BigInt(project.backendGeneration) },
    label: worker.label, role: worker.role, sessionId: worker.sessionId ?? "", state: worker.state, revision: { value: revision },
    lastQueueItemId: worker.lastQueueItemId ?? "" });
}

export class PairedWorkerController {
  readonly #flights = new Map<string, { operationId: string; promise: Promise<void> }>();
  readonly #lifetime = new AbortController();
  readonly #unsubscribe: () => void;
  #reportTimer?: NodeJS.Timeout;
  #readingReports?: Promise<void>;
  constructor(readonly store: OperationalStore, readonly peers: DevicePeerOwner, readonly goals: CollaborationGoalManager,
    readonly readSettings: () => CollaborationSettings, readonly nodeId: string, readonly host: Pick<SessionHost, "enqueueServiceInput">) {
    this.#unsubscribe = peers.onRouteAvailable(deviceId => {
      for (const { worker } of pairedWorkers(store)) {
        if (worker.deviceId === deviceId && worker.pending) void this.deliver(worker.workerId, this.#lifetime.signal, true).catch(() => {});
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
    await Promise.allSettled([...this.#flights.values()].map(entry => entry.promise).concat(this.#readingReports ?? []));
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

  async manage(actor: ConnectionRecord, request: contract.ManagePairedWorkerRequest, signal: AbortSignal) {
    if (!request.operationId || request.operationId.length > 256 || !request.command.case) throw new StoreError("A Worker operation and command are required.");
    const bodyHash = operationBodyHash(Buffer.from(toBinary(contract.ManagePairedWorkerRequestSchema, request)).toString("base64"));
    const receipt = this.store.findSetting<CommandReceipt>("service", receipts, request.operationId)?.value;
    if (receipt && (receipt.controllerDeviceId !== actor.deviceId || receipt.bodyHash !== bodyHash)) throw new AuthorizationError("The Worker operation already belongs to another request.");
    const originalWorker = receipt && this.store.getSetting<OutgoingPairedWorker>("service", roster, receipt.workerId).value;
    const assertLead = originalWorker ? this.goals.captureLeadForPairedReceipt(originalWorker)
      : this.goals.captureLeadForExecutionDevice(request.goalId, request.callerLeadSessionId);
    const workerId = this.store.transaction(() => {
      signal.throwIfAborted(); assertLead();
      if (receipt) return receipt.workerId;
      const worker = request.command.case === "open" ? this.#open(actor, request, request.command.value)
        : request.command.case === "update" ? this.#update(actor, request, request.command.value) : undefined;
      if (!worker) throw new StoreError("Unknown Worker command.");
      this.store.setSetting("service", receipts, request.operationId, { workerId: worker.workerId, controllerDeviceId: actor.deviceId, bodyHash });
      return worker.workerId;
    });
    const row = () => this.store.getSetting<OutgoingPairedWorker>("service", roster, workerId);
    const pending = row().value.pending;
    if (pending && (pending.operationId === request.operationId || request.command.case === "update" && request.command.value.action.case === "retry")) {
      await this.deliver(workerId, signal, receipt !== undefined || request.command.case === "update" && request.command.value.action.case === "retry");
    }
    assertLead(); signal.throwIfAborted();
    const latest = row();
    return create(contract.ManagePairedWorkerResponseSchema, { worker: publicPairedWorker({ worker: latest.value, revision: latest.revision }) });
  }

  forward(actor: ConnectionRecord, request: contract.ForwardPairedWorkerToolRequest, signal: AbortSignal, host: SessionHost,
    read: (tool: string, args: Record<string, unknown>, workerId: string, leadId: string) => unknown) {
    const worker = this.store.getSetting<OutgoingPairedWorker>("service", roster, request.workerId).value;
    if (worker.deviceId !== actor.deviceId || worker.sessionId !== request.workerSessionId || worker.project.serverId !== request.executionServerId
      || worker.goalId !== request.goalId || worker.leadSessionId !== request.leadSessionId || !acceptsWorkerTools(worker)
      || request.argumentsJson.length > 192_000) throw new AuthorizationError("This device does not own the original Worker.");
    const lead = this.goals.captureLeadForExecutionDevice(worker.goalId, worker.leadSessionId);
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
    let result: unknown;
    if (request.tool === "send_to_lead") {
      if (Object.keys(args).some(key => key !== "worker_id" && key !== "message") || !("message" in args) || typeof args.message !== "string"
        || !args.message.trim() || args.message.length > 32_000 || !/^[a-f0-9]{64}$/u.test(request.requestId)) throw new StoreError("Invalid Worker report.");
      const queueItemId = this.#enqueueReport(host, worker, request.assignmentOperationId, pairedWorkerId("paired-report", worker.workerId, request.requestId), args.message, current);
      result = { worker_id: worker.workerId, lead_session_id: worker.leadSessionId, queue_item_id: queueItemId };
    } else {
      if (!["read_lead_history", "lead_status", "read_lead"].includes(request.tool)) throw new AuthorizationError("Only original Lead reads are available.");
      result = read(request.tool, args as Record<string, unknown>, worker.workerId, worker.leadSessionId);
    }
    current();
    const bytes = new TextEncoder().encode(JSON.stringify(result));
    if (bytes.length > 256_000) throw new StoreError("The Lead response exceeds the Worker limit.");
    return create(contract.ForwardPairedWorkerToolResponseSchema, { resultJson: bytes });
  }

  #enqueueReport(host: Pick<SessionHost, "enqueueServiceInput">, worker: OutgoingPairedWorker, assignmentOperationId: string,
    operationId: string, body: string, assertRoute: () => void): string {
    const report = { workerId: worker.workerId, goalId: worker.goalId, leadSessionId: worker.leadSessionId, workerSessionId: worker.sessionId!,
      workerLabel: worker.label, body };
    const identity = { deviceId: worker.deviceId, serverId: worker.project.serverId, assignmentOperationId };
    const check = () => { assertRoute(); assertPairedReportBinding(this.store, report, identity); };
    check();
    return host.enqueueServiceInput({ operationId, sessionId: worker.leadSessionId, source: "system", originSessionId: report.workerSessionId,
      pairedWorkerReport: identity, collaborationReportOrigin: report, prompt: { text: `[From ${worker.label}]\n${body}`, files: [], images: [], mentions: [], disposition: "prompt" },
      onAdmitted: store => { check(); store.deleteSetting("service", awaitingReports, reportKey(worker.workerId, assignmentOperationId)); }
    }).value.queueItemId;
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

  #open(actor: ConnectionRecord, request: contract.ManagePairedWorkerRequest, open: contract.OpenPairedWorker): OutgoingPairedWorker {
    const goal = this.store.getCollaborationGoal(request.goalId), project = open.project;
    if (open.expectedGoalRevision?.value !== goal.revision || !project || !open.device) throw new StoreError("The selected Goal or execution project changed.");
    const leadProject = this.store.getTarget(goal.targetId);
    if (leadProject.descriptor.remoteWorkspace?.kind === "ssh" || this.store.getSession(goal.leadSessionId).descriptor.remoteWorkspace?.kind === "ssh") {
      throw new AuthorizationError("A Lead running on an SSH host cannot place a Worker on another computer.");
    }
    const authority = this.peers.capture(actor, fromProtoRouteIdentity(open.device), capabilities);
    authority.assertCurrent(capabilities);
    const local = this.store.listCollaborationWorkers({ includeArchived: true }), paired = pairedWorkers(this.store);
    if (local.filter(worker => !worker.runtimeReleased && worker.status !== "archived" && worker.status !== "stopped").length
      + activePairedWorkerCount(this.store) >= this.readSettings().workerHardLimit) throw new StoreError("The collaboration worker hard limit is reached.");
    const team = local.filter(worker => worker.goalId === goal.id && worker.status !== "archived");
    const other = paired.filter(({ worker }) => worker.goalId === goal.id && worker.state !== "archived" && !worker.openingRejected);
    if (goal.maximumWorkers !== undefined && team.length + other.length >= goal.maximumWorkers) throw new StoreError("The Goal reached its worker limit.");
    if ([...team.map(worker => worker.label), ...other.map(({ worker }) => worker.label)].some(label => label.toLowerCase() === open.label.trim().toLowerCase())) {
      throw new StoreError("A Worker with that label already belongs to the Goal.");
    }
    const selected = pairedWorkerProject.parse({ serverId: project.serverId, targetId: project.targetId, backendId: project.backendId,
      providerId: project.providerId, modelId: project.modelId, targetRevision: project.targetRevision?.value.toString(), backendGeneration: Number(project.backendGeneration) });
    const id = pairedWorkerId("worker", goal.id, actor.deviceId, request.operationId);
    const command = pairedWorkerCommand.parse({ kind: "open", goalId: goal.id, workerId: id, operationId: request.operationId,
      executionServerId: selected.serverId, leadSessionId: goal.leadSessionId, project: selected, label: open.label, role: open.role, initialTask: open.initialTask });
    const { opaqueRef, nativeSessionId } = this.store.getSession(goal.leadSessionId).descriptor.binding;
    const worker: OutgoingPairedWorker = { workerId: id, goalId: goal.id, leadSessionId: goal.leadSessionId, controllerDeviceId: actor.deviceId,
      leadNativeBinding: { opaqueRef, ...(nativeSessionId === undefined ? {} : { nativeSessionId }) },
      leadProjectRevision: leadProject.revision.toString(), deviceId: authority.identity.targetDeviceId,
      deviceName: this.store.getDevice(authority.identity.targetDeviceId).name, relationId: authority.identity.relationId,
      relationRevision: authority.identity.relationRevision.toString(), project: selected, label: open.label.trim(), role: open.role.trim(),
      state: "opening", sessionId: pairedSessionId(this.nodeId, actor.deviceId, id), pending: command };
    this.store.touchCollaborationGoal(goal.id, goal.leadSessionId, goal.revision);
    this.store.setSetting("service", roster, id, worker); return worker;
  }

  #update(actor: ConnectionRecord, request: contract.ManagePairedWorkerRequest, update: contract.PairedWorkerAction) {
    const row = this.store.getSetting<OutgoingPairedWorker>("service", roster, update.workerId), worker = row.value;
    if (worker.controllerDeviceId !== actor.deviceId || worker.goalId !== request.goalId || worker.leadSessionId !== request.callerLeadSessionId) {
      throw new AuthorizationError("This device does not own the original Worker.");
    }
    if (row.revision !== update.expectedRevision?.value) throw new RevisionConflictError("Worker", worker.workerId, update.expectedRevision?.value ?? 0n, row.revision);
    const action = update.action;
    if (action.case === "retry" && action.value && worker.pending) return worker;
    const ending = action.case === "release" || action.case === "archive";
    if (!worker.sessionId || (ending ? !["ready", "opening", "sending"].includes(worker.state) : worker.state !== "ready" || worker.pending)) {
      throw new StoreError("The original Worker command requires confirmation.");
    }
    if (!action.case || action.case === "retry" || !action.value) throw new StoreError("Invalid Worker command.");
    const command = pairedWorkerCommand.parse({ kind: action.case, workerId: worker.workerId, goalId: worker.goalId, leadSessionId: worker.leadSessionId,
      sessionId: worker.sessionId, executionServerId: worker.project.serverId, operationId: request.operationId,
      ...(action.case === "send" ? { message: action.value } : {}) });
    const next: OutgoingPairedWorker = { ...worker, pending: command, state: action.case === "send" ? "sending" : action.case === "release" ? "releasing" : "archiving" };
    this.store.setSetting("service", roster, worker.workerId, next); return next;
  }

  async deliver(workerId: string, signal: AbortSignal, readReceiptFirst = false): Promise<void> {
    const operationId = this.store.getSetting<OutgoingPairedWorker>("service", roster, workerId).value.pending?.operationId;
    if (!operationId) return;
    const previous = this.#flights.get(workerId);
    if (previous?.operationId === operationId) return previous.promise;
    const flight = (previous?.promise ?? Promise.resolve()).catch(() => {}).then(() => this.#dispatch(workerId, signal, readReceiptFirst));
    this.#flights.set(workerId, { operationId, promise: flight });
    try { await flight; }
    finally { if (this.#flights.get(workerId)?.promise === flight) this.#flights.delete(workerId); }
  }
  async #invokeWorker(route: ReturnType<DevicePeerOwner["captureBinding"]>, method: contract.HostedAgentPeerMethod.WORKER_COMMAND | contract.HostedAgentPeerMethod.WORKER_SETTLEMENT,
    request: PairedWorkerCommand | PairedWorkerSettlementQuery | { kind: "command_receipt"; command: PairedWorkerCommand }, signal: AbortSignal, maximumBytes: number): Promise<unknown> {
    const observation = method === contract.HostedAgentPeerMethod.WORKER_SETTLEMENT;
    const result = await this.peers.dispatch(route, { action: "invokeHostedAgent", capability: "collaboration_workers", effectKind: observation ? "read_only" : "side_effect", signal,
      payload: create(contract.DevicePeerCommandSchema, { capability: contract.DevicePeerCapabilityKind.COLLABORATION_WORKERS,
        effect: observation ? contract.DevicePeerEffectKind.READ_ONLY : contract.DevicePeerEffectKind.SIDE_EFFECT,
        action: { case: "invokeHostedAgent", value: { method, requestBytes: new TextEncoder().encode(JSON.stringify(request)) } } }) });
    if (result.outcome !== "completed") return undefined;
    const payload = result.value as { case?: unknown; value?: unknown } | undefined;
    if (payload?.case !== "hostedAgent" || !isMessage(payload.value, contract.DevicePeerHostedAgentResultSchema)
      || payload.value.responseBytes.byteLength > maximumBytes) throw new StoreError("Invalid executing Worker receipt.");
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload.value.responseBytes)) as unknown;
  }

  async #dispatch(workerId: string, signal: AbortSignal, readReceiptFirst: boolean) {
    const row = this.store.getSetting<OutgoingPairedWorker>("service", roster, workerId), worker = row.value, command = worker.pending;
    if (!command) return;
    const assertReceipt = this.goals.captureLeadForPairedReceipt(worker);
    const authority = this.peers.captureBinding(worker.controllerDeviceId, worker.deviceId, capabilities);
    if (authority.identity.relationId !== worker.relationId || authority.identity.relationRevision.toString() !== worker.relationRevision) {
      throw new AuthorizationError("The original Worker device authorization changed.");
    }
    const combined = AbortSignal.any([signal, this.#lifetime.signal, AbortSignal.timeout(60_000)]);
    const check = () => { assertReceipt(); authority.assertCurrent(capabilities); combined.throwIfAborted(); };
    let ack;
    if (readReceiptFirst) {
      const observed = await this.#invokeWorker(authority, contract.HostedAgentPeerMethod.WORKER_SETTLEMENT, { kind: "command_receipt", command }, combined, 4_096);
      check();
      if (observed === undefined) return;
      ack = pairedWorkerReceiptObservation.parse(observed).receipt;
    }
    if (!ack) {
      const assertLead = this.goals.captureLeadForExecutionDevice(worker.goalId, worker.leadSessionId);
      const value = await this.#invokeWorker(authority, contract.HostedAgentPeerMethod.WORKER_COMMAND, command, combined, 4_096);
      assertLead(); check();
      if (value === undefined) return;
      ack = pairedWorkerReceipt.parse(value);
    }
    const rejectedOpening = command.kind === "open" && ack.state === "released" && ack.queueItemId === undefined;
    if (ack.workerId !== workerId || ack.operationId !== command.operationId || worker.sessionId && ack.sessionId !== worker.sessionId
      || !rejectedOpening && (ack.state !== (command.kind === "release" ? "released" : command.kind === "archive" ? "archived" : "ready")
        || (command.kind === "send" || command.kind === "open" && command.initialTask) && !ack.queueItemId)) throw new StoreError("The executing Worker returned a different receipt.");
    this.store.transaction(() => {
      const current = this.store.getSetting<OutgoingPairedWorker>("service", roster, workerId);
      if (current.revision !== row.revision) throw new StoreError("The pending Worker command changed during delivery.");
      const { pending: _pending, ...confirmed } = current.value;
      this.store.setSetting("service", roster, workerId, { ...confirmed, state: ack.state, sessionId: ack.sessionId,
        ...(rejectedOpening ? { openingRejected: true } : {}),
        ...(ack.queueItemId ? { lastQueueItemId: ack.queueItemId } : {}) });
      if (ack.queueItemId) {
        this.store.setSetting("service", workerId, assignmentPrefix + command.operationId, ack.queueItemId);
        this.#trackReport(worker, command.operationId, ack.queueItemId);
      }
    });
    this.#scheduleReports();
  }
}
