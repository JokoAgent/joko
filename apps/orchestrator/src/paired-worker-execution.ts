import { createHash, randomUUID } from "node:crypto";
import { posix, win32 } from "node:path";
import { incomingScope, readIndexedWorker, sessionBindingKey, WORKER_QUESTION_DENIAL, type WorkerSourceLabels } from "./paired-worker-binding.js";
import { PairedWorkerRuntimeHandoffs, type PairedWorkerRuntimeRoute } from "./paired-worker-runtime.js";
import { z } from "zod";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { ErrorInfoSchema, ForwardPairedWorkerToolRequestSchema, supportsModelSpeed, type ForwardPairedWorkerToolRequest } from "@joko/contracts";
import type { PairedWorkerToolForwarder } from "@joko/device-peer";
import { MAX_WORKERS } from "@joko/runtime-governance";
import type { BridgeToolCallContext } from "./mcp-router.js";
import { isTargetDeleted, operationBodyHash, type OperationalStore, type QueueItemRecord, type StoredSession } from "@joko/store";
import type { CollaborationPartners } from "./collaboration-partners.js";
import type { HostedAgentSettings } from "./hosted-agent-settings.js";
import { RuntimeGovernanceSettingsRepository } from "./runtime-governance-settings.js";
import { planWorkerWorkspace, readWorkerWorkspaceBinding, reviewPairedWorkerDirectory, type WorkerWorkspacePlan } from "./collaboration-worker-workspace.js";
import { serviceQueueIdForOperation, serviceSessionIdForOperation, type SessionHost } from "./session-host.js";
import { sessionReferenceMessage } from "./session-reference-text.js";

const id = z.string().min(1).max(256).refine(value => !/[\0\r\n]/u.test(value));
const text = z.string().trim().min(1).max(32_000);
const revision = z.string().regex(/^[1-9]\d{0,18}$/u);
export const pairedWorkerDirectory = z.string().min(1).max(4096).refine(value =>
  !/[\0\r\n]/u.test(value) && (posix.isAbsolute(value) || win32.isAbsolute(value)), "An absolute directory on the execution computer is required.");
export const pairedWorkerDirectoryFingerprint = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
export const pairedWorkerPartner = z.strictObject({
  id,
  profileVersion: z.number().int().positive().safe(),
  displayName: z.string().trim().min(1).max(256),
});
export const pairedWorkerProject = z.strictObject({ serverId: id, targetId: id, targetRevision: revision, backendId: id,
  backendGeneration: z.number().int().nonnegative().safe(), providerId: id, modelId: id,
  effort: id.optional(), fastMode: z.union([z.literal(true), z.literal("ultrafast")]).optional(),
  workingDirectory: pairedWorkerDirectory.optional(),
  directoryFingerprint: pairedWorkerDirectoryFingerprint.optional(),
  permissionMode: z.enum(["auto", "bypassPermissions"]).optional(),
  partner: pairedWorkerPartner.optional() }).refine(value => !value.directoryFingerprint || !!value.workingDirectory);
const owner = { workerId: id, goalId: id, leadSessionId: id, executionServerId: id, operationId: id };
const open = z.strictObject({ ...owner, kind: z.literal("open"), project: pairedWorkerProject,
  label: z.string().trim().min(1).max(64), role: z.string().trim().min(1).max(128), initialTask: z.string().trim().max(32_000) });
const interruptTarget = z.strictObject({ assignmentOperationId: id, queueItemId: id, runId: id, attemptId: id });
export const pairedWorkerInterruptPlan = z.strictObject({ target: interruptTarget.nullable() });
export type PairedWorkerInterruptPlan = z.infer<typeof pairedWorkerInterruptPlan>;
const stopOutcome = z.enum(["not_running", "requested", "stopped", "unconfirmed"]);
export type PairedWorkerStopOutcome = z.infer<typeof stopOutcome>;
const interruptKey = (operationId: string) => "paired-worker-interrupt:" + operationId;
interface ExecutionInterruptReceipt { commandHash: string; queueItemId: string; stopOutcome: PairedWorkerStopOutcome }
export const pairedWorkerCommand = z.discriminatedUnion("kind", [open,
  z.strictObject({ ...owner, kind: z.literal("send"), sessionId: id, message: text }),
  z.strictObject({ ...owner, kind: z.literal("interrupt"), sessionId: id, message: text, plan: pairedWorkerInterruptPlan }),
  z.strictObject({ ...owner, kind: z.literal("stop"), sessionId: id, plan: pairedWorkerInterruptPlan }),
  z.strictObject({ ...owner, kind: z.literal("release"), sessionId: id }),
  z.strictObject({ ...owner, kind: z.literal("archive"), sessionId: id })]);
export const pairedWorkerReceipt = z.strictObject({ workerId: id, sessionId: id, operationId: id,
  state: z.enum(["ready", "released", "archived"]), queueItemId: id.optional(), stopOutcome: stopOutcome.optional() });
export const pairedWorkerSettlementQuery = z.strictObject({ ...owner, sessionId: id, queueItemId: id });
export const pairedWorkerReceiptQuery = z.strictObject({ kind: z.literal("command_receipt"), command: pairedWorkerCommand });
export const pairedWorkerReceiptObservation = z.strictObject({ receipt: pairedWorkerReceipt.nullable() });
export const pairedWorkerOpenProfileQuery = z.strictObject({ kind: z.literal("open_profile"), command: open });
export const pairedWorkerBoundProfileQuery = z.strictObject({ kind: z.literal("bound_profile"), workerId: id, goalId: id, leadSessionId: id,
  executionServerId: id, sessionId: id });
export type PairedWorkerBoundProfileQuery = z.infer<typeof pairedWorkerBoundProfileQuery>;
export const pairedWorkerInterruptQuery = pairedWorkerBoundProfileQuery.extend({ kind: z.literal("interrupt_target") });
export type PairedWorkerInterruptQuery = z.infer<typeof pairedWorkerInterruptQuery>;
const activityWorker = z.strictObject({ workerId: id, sessionId: id });
export const pairedWorkerActivityQuery = z.strictObject({ kind: z.literal("turn_activity"), goalId: id, leadSessionId: id,
  executionServerId: id, workers: z.array(activityWorker).min(1).max(MAX_WORKERS) });
export type PairedWorkerActivityQuery = z.infer<typeof pairedWorkerActivityQuery>;
export const pairedWorkerActivityObservation = z.strictObject({ workers: z.array(activityWorker.extend({ running: z.boolean() })).max(MAX_WORKERS) });
const openedProfile = z.strictObject({ workingDirectory: z.string().min(1).max(32_768), effort: id.optional(),
  fastMode: z.union([z.boolean(), z.literal("ultrafast")]), permissionMode: z.enum(["ask", "auto", "bypassPermissions"]) });
export const pairedWorkerOpenProfileObservation = z.strictObject({ receipt: pairedWorkerReceipt, profile: openedProfile.optional() });
export const pairedWorkerSettlement = z.discriminatedUnion("state", [
  pairedWorkerSettlementQuery.extend({ state: z.enum(["pending", "removed", "failed", "no_reply", "changed"]) }),
  pairedWorkerSettlementQuery.extend({ state: z.literal("manual"), requestId: z.string().regex(/^[a-f0-9]{64}$/u) }),
  pairedWorkerSettlementQuery.extend({ state: z.literal("reply"), messageId: id, body: z.string().min(1).max(8_000) })
]);
export const pairedWorkerReportNotAdmitted = "REPORT_NOT_ADMITTED";
export function pairedWorkerReportRejectionId(request: ForwardPairedWorkerToolRequest): string {
  return pairedWorkerId("paired-report-refusal", request.workerId, request.goalId, request.leadSessionId, request.workerSessionId,
    request.executionServerId, request.assignmentOperationId, request.requestId);
}

export function pairedWorkerReportReceiptId(request: ForwardPairedWorkerToolRequest, result: Uint8Array): string {
  return pairedWorkerId("paired-report-receipt", pairedWorkerReportRejectionId(request), request.tool,
    request.requestSameTurn ? "steer" : "queue", createHash("sha256").update(request.argumentsJson).digest("hex"),
    createHash("sha256").update(result).digest("hex"));
}

const reportReceipt = z.strictObject({
  worker_id: id, lead_session_id: id, queue_item_id: id,
  delivery: z.enum(["queue", "steered", "steer_requested", "dispatch_unknown", "failed", "cancelled"]).optional(),
  steer_fallback_reason: z.enum(["STEER_UNSUPPORTED", "INPUT_BOUNDARY_BUSY", "NO_ACTIVE_TURN"]).optional()
});

function unconfirmedReport() {
  return Object.assign(new Error("The Lead may already have queued this report. Check the original Lead task before sending again."),
    { code: "DELIVERY_UNKNOWN" });
}

function checkedReportReceipt(request: ForwardPairedWorkerToolRequest, result: Uint8Array, receiptId: string | undefined, requested: boolean) {
  // An older controller has no correlation field. Its queue ID still derives
  // from the exact Worker and the native operation identity on both versions.
  const queueId = serviceQueueIdForOperation(pairedWorkerId("paired-report", request.workerId, request.requestId));
  if (receiptId !== undefined && receiptId !== pairedWorkerReportReceiptId(request, result)) throw unconfirmedReport();
  const receipt = reportReceipt.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(result)));
  if (receipt.worker_id !== request.workerId || receipt.lead_session_id !== request.leadSessionId || receipt.queue_item_id !== queueId
    || !request.requestSameTurn && receipt.delivery !== undefined && receipt.delivery !== "queue"
    || receipt.steer_fallback_reason && (!request.requestSameTurn || receipt.delivery !== "queue")
    || request.requestSameTurn && receiptId !== undefined && !receipt.delivery) throw unconfirmedReport();
  if (!requested || receipt.delivery) return receipt;
  return { ...receipt, delivery: "queue", ...(request.requestSameTurn && { steer_fallback_reason: "STEER_UNSUPPORTED" }) };
}
export type PairedWorkerSettlementQuery = z.infer<typeof pairedWorkerSettlementQuery>;
export type PairedWorkerCommand = z.infer<typeof pairedWorkerCommand>;
export type PairedWorkerReceipt = z.infer<typeof pairedWorkerReceipt>;
export type PairedWorkerProject = z.infer<typeof pairedWorkerProject>;
export type PairedWorkerOpenedProfile = z.infer<typeof openedProfile>;

class WorkerAdmissionUnavailable extends Error {}

function assertWorkerConfiguration(project: PairedWorkerProject, session: StoredSession["descriptor"],
  model: { providerId: string; modelId: string } = project) {
  if (session.providerId !== model.providerId || session.modelId !== model.modelId
    || session.permissionMode !== (project.permissionMode ?? "ask") || session.fastMode !== (project.fastMode ?? false)
    || project.effort !== undefined && session.effort !== project.effort) {
    throw new Error("The executing Worker's native model or requested options changed.");
  }
}

const retiredScope = "retired-paired-workers-v1";
const manualKey = (queueItemId: string) => "paired-manual-report:" + queueItemId;
function manualReportAttempts(store: OperationalStore, sessionId: string, key: string): readonly string[] {
  const marker = store.findSetting<string | readonly string[]>("service", sessionId, key)?.value;
  if (typeof marker !== "string") return marker ?? [];
  const previous = store.findSetting<readonly string[]>("service", sessionId, key + ":previous")?.value ?? [];
  return [...previous, marker];
}
function writeManualReportAttempts(store: OperationalStore, sessionId: string, key: string, attempts: readonly string[]): void {
  store.transaction(() => {
    // Older executors still read the latest request as a string.
    const current = attempts.at(-1), previousKey = key + ":previous";
    if (current) store.setSetting("service", sessionId, key, current);
    else store.deleteSetting("service", sessionId, key);
    if (attempts.length > 1) store.setSetting("service", sessionId, previousKey, attempts.slice(0, -1));
    else store.deleteSetting("service", sessionId, previousKey);
  });
}
function originalPrompt(store: OperationalStore, item: QueueItemRecord): boolean {
  const op = store.getOperation(item.operationId);
  return op.kind === "service_send_input" && op.status === "completed" && typeof op.body === "object" && op.body !== null
    && "source" in op.body && op.body.source === "system" && "sessionId" in op.body && op.body.sessionId === item.sessionId
    && "prompt" in op.body && operationBodyHash(op.body.prompt) === operationBodyHash(item.body);
}
export function pairedWorkerId(kind: string, ...components: string[]) {
  return kind + "-" + createHash("sha256").update(JSON.stringify(components)).digest("hex");
}
export function pairedSessionId(controllerServerId: string, controllerDeviceId: string, workerId: string) {
  return serviceSessionIdForOperation(pairedWorkerId("paired-open", controllerServerId, controllerDeviceId, workerId));
}
export interface IncomingPairedWorker {
  readonly source?: WorkerSourceLabels;
  readonly workspace?: WorkerWorkspacePlan;
  readonly controllerServerId: string; readonly controllerDeviceId: string;
  readonly desktopDeviceId?: string;
  readonly open: z.infer<typeof open>; readonly computerGeneration: number; readonly providerGeneration: number;
  readonly sessionId?: string; readonly sessionGeneration?: number;
  readonly nativeBinding?: { readonly opaqueRef: string; readonly nativeSessionId?: string };
  readonly openingRejected?: true;
  readonly openedProfile?: PairedWorkerOpenedProfile;
  readonly modelComputer?: { readonly memberKey: string; readonly backendId: string; readonly backendGeneration: number; readonly nativeBackendGeneration?: number; readonly providerId: string; readonly modelId: string };
  readonly relocatedRuntime?: PairedWorkerRuntimeRoute & { readonly binding: StoredSession["descriptor"]["binding"] };
  readonly state: "opening" | "ready" | "released" | "archived";
}
export function activeIncomingWorkers(store: OperationalStore): IncomingPairedWorker[] {
  return store.listSettings("service", incomingScope).map(row => row.value as IncomingPairedWorker)
    .filter(row => row.state === "opening" || row.state === "ready");
}
export function incomingPairedWorker(store: OperationalStore, sessionId: string): IncomingPairedWorker | undefined {
  const owner = readIndexedWorker(store, sessionId);
  if (!owner) return undefined;
  const expected = owner.sessionId ?? pairedSessionId(owner.controllerServerId, owner.controllerDeviceId, owner.open.workerId);
  if (expected !== sessionId) throw new Error("The executing Worker binding has changed.");
  return owner;
}
export function isActiveIncomingPairedWorker(store: OperationalStore, sessionId: string): boolean {
  try {
    const owner = incomingPairedWorker(store, sessionId);
    return owner !== undefined && (owner.state === "opening" || owner.state === "ready");
  } catch {
    return true;
  }
}

/** One durable execution owner for all authenticated Device routes on this service. */
export class PairedWorkerExecution {
  readonly #active = new Map<string, Promise<unknown>>();
  readonly #runtimeHandoffs: PairedWorkerRuntimeHandoffs;
  #startupRecovered = false;
  #bridge?: PairedWorkerToolForwarder;
  constructor(readonly nodeId: string, readonly settings: HostedAgentSettings,
    readonly host: Pick<SessionHost, "createServiceSession" | "enqueueServiceInput" | "closeIfActive" | "assertSessionLifecycleIdle">
      & Partial<Pick<SessionHost, "collaborationGroupForSession" | "collaborationRuntimeSources" | "setPairedWorkerRuntimeHandoffs" | "supportsLocalWorkerWorkspace" | "setPairedWorkerQueueGuard" | "isPrivateSessionCreationClosed" | "releasePrivateSessionCreationReceipt" | "readLiveTurnRunning" | "isSessionActive" | "abort" | "drainQueuedInput">>,
    readonly forwardDesktop?: (controllerDeviceId: string, desktopDeviceId: string) => PairedWorkerToolForwarder,
    readonly partners?: CollaborationPartners) {
    this.#runtimeHandoffs = new PairedWorkerRuntimeHandoffs(settings, () => host.collaborationRuntimeSources?.() ?? [], binding => this.assertExecution(binding));
    host.setPairedWorkerRuntimeHandoffs?.(this.#runtimeHandoffs);
    host.setPairedWorkerQueueGuard?.((item, claiming) => {
      const current = incomingPairedWorker(settings.store, item.sessionId);
      if (!current) return;
      const assigned = settings.store.findSetting("service", item.sessionId, "paired-worker-input:" + item.id);
      if (current.state === "ready" && (current.modelComputer || current.relocatedRuntime || assigned)) {
        if (!assigned && settings.store.getRun(item.runId).descriptor.source === "user") return;
        this.#assertAuthority(current, false, item.state === "accepted" || claiming === true);
        if (assigned) this.#assertConfiguration(current);
        if (assigned && item.state === "dispatching" && item.backendInstanceGeneration !== undefined) {
          // Session activation may renew the Attempt after the queue claim.
          // The claimed Queue keeps its original Backend instance throughout.
          const key = "paired-worker-dispatch:" + item.id;
          const recorded = settings.store.findSetting<number>("service", item.sessionId, key);
          if (!recorded) settings.store.setSetting("service", item.sessionId, key, item.backendInstanceGeneration);
          else if (recorded.value !== item.backendInstanceGeneration) throw new Error("The executing Worker's claimed Backend changed.");
        }
      } else if (assigned) {
        throw new Error("The paired Worker no longer owns this queued input.");
      }
    });
  }

  recoverAfterBackendStartup(): void {
    if (this.#startupRecovered) return;
    for (const binding of activeIncomingWorkers(this.settings.store)) {
      if (binding.state === "opening") this.#closedOpening(binding, binding.open);
      else this.#runtimeHandoffs.rememberStartup(binding);
    }
    this.#startupRecovered = true;
  }

  async resumeModelComputerQueues(refresh: (backendId: string) => Promise<boolean>): Promise<void> {
    const workers = activeIncomingWorkers(this.settings.store);
    const sourceOf = (worker: IncomingPairedWorker) => worker.relocatedRuntime?.backendId ?? worker.modelComputer?.backendId;
    const sources = new Set(workers.filter(worker => worker.state === "ready").map(sourceOf));
    await Promise.allSettled([...sources].map(async backendId => {
      if (!backendId || !await refresh(backendId)) return;
      for (const worker of workers) {
        if (worker.state !== "ready" || !worker.sessionId || backendId !== sourceOf(worker)) continue;
        const current = incomingPairedWorker(this.settings.store, worker.sessionId);
        if (current?.state === "ready" && sourceOf(current) === backendId) this.host.drainQueuedInput?.(worker.sessionId, "system");
      }
    }));
  }

  bindBridge(forward: PairedWorkerToolForwarder) {
    this.#bridge = forward;
    return () => { if (this.#bridge === forward) this.#bridge = undefined; };
  }

  async forward(binding: IncomingPairedWorker, tool: string, args: Readonly<Record<string, unknown>>,
    context: BridgeToolCallContext, signal: AbortSignal) {
    const bridge = binding.desktopDeviceId === undefined ? this.#bridge : this.forwardDesktop?.(binding.controllerDeviceId, binding.desktopDeviceId);
    const store = this.settings.store;
    const { sessionId } = binding;
    if (!bridge || !sessionId || args["worker_id"] !== binding.open.workerId
      || !["send_to_lead", "read_lead_history", "read_lead", "lead_status"].includes(tool)) throw new Error("The original Lead route is unavailable.");
    const requireCurrent = () => {
      signal.throwIfAborted(); context.assertCurrent?.();
      const current = incomingPairedWorker(store, context.sessionId);
      if (binding.desktopDeviceId === undefined && this.#bridge !== bridge || !current || current.state !== "ready"
        || current.open.workerId !== binding.open.workerId || current.desktopDeviceId !== binding.desktopDeviceId) throw new Error("The Worker binding has retired.");
      this.assertExecution(current);
    };
    requireCurrent();
    let assignment = "";
    let manual: { key: string; requestId: string } | undefined;
    if (tool === "send_to_lead") {
      const input = context.inputQueueItem;
      if (!input || !context.assertNativeRoot || !/^[a-f0-9]{64}$/u.test(context.effectIdentity ?? "")) throw new Error("Only the native root Worker can report its assigned turn.");
      context.assertNativeRoot(); context.nativeRootQueueInput?.assertCurrent();
      const item = store.getQueueItem(input.id), run = store.getRun(input.runId).descriptor;
      if (item.sessionId !== context.sessionId || item.runId !== run.id || item.attemptId !== input.attemptId || run.activeAttemptId !== input.attemptId
        || run.source !== "system" || !["dispatching", "backend_accepted"].includes(item.state)
        || context.nativeRootQueueInput && context.nativeRootQueueInput.queueItemId !== item.id) throw new Error("This turn was not assigned by the original Lead.");
      assignment = store.getSetting<string>("service", context.sessionId, "paired-worker-input:" + item.id).value;
    }
    const { delivery, ...reportArgs } = args;
    if (delivery !== undefined && (tool !== "send_to_lead" || delivery !== "queue" && delivery !== "steer")) throw new Error("Invalid Worker report delivery.");
    const bytes = new TextEncoder().encode(JSON.stringify(tool === "send_to_lead" ? reportArgs : args));
    if (bytes.length > 192_000) throw new Error("Worker tool input exceeds its limit.");
    if (tool === "send_to_lead") {
      const item = store.getQueueItem(context.inputQueueItem!.id);
      if (typeof args["message"] !== "string" || !args["message"].trim() || args["message"].length > 32_000
        || Object.keys(reportArgs).some(key => key !== "worker_id" && key !== "message") || !originalPrompt(store, item)
        || store.hasNativeSteerForInput(item)) throw new Error("The native report requires the original, unmodified Lead input.");
      // The remote call can take effect before either process sees its receipt.
      manual = { key: manualKey(item.id), requestId: context.effectIdentity! };
      const attempts = manualReportAttempts(store, sessionId, manual.key);
      if (!attempts.includes(manual.requestId)) writeManualReportAttempts(store, sessionId, manual.key, [...attempts, manual.requestId]);
    }
    const request = create(ForwardPairedWorkerToolRequestSchema, { workerId: binding.open.workerId, goalId: binding.open.goalId,
      leadSessionId: binding.open.leadSessionId, workerSessionId: sessionId, executionServerId: this.nodeId, tool,
      argumentsJson: bytes, requestId: context.effectIdentity ?? "", assignmentOperationId: assignment, requestSameTurn: delivery === "steer" });
    try {
      const response = await bridge(request, signal);
      requireCurrent();
      if (response.resultJson.byteLength > 256_000) throw new Error("The Lead's response exceeds its limit.");
      if (manual) return checkedReportReceipt(request, response.resultJson, response.reportReceiptId, delivery !== undefined);
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(response.resultJson)) as unknown;
    } catch (error) {
      if (!manual) throw error;
      signal.throwIfAborted();
      if (!(error instanceof ConnectError) || error.code !== Code.FailedPrecondition
        || !error.findDetails(ErrorInfoSchema).some(detail => detail.code === pairedWorkerReportNotAdmitted
          && detail.diagnosticId === pairedWorkerReportRejectionId(request))) throw unconfirmedReport();
      requireCurrent();
      const { key, requestId } = manual;
      const attempts = manualReportAttempts(store, sessionId, key);
      writeManualReportAttempts(store, sessionId, key, attempts.filter(id => id !== requestId));
      throw Object.assign(new Error("The Lead did not accept this report."), { code: pairedWorkerReportNotAdmitted });
    }
  }

  async execute(controllerServerId: string, controllerDeviceId: string, input: PairedWorkerCommand,
    assertRoute: () => void, desktopDeviceId?: string, source?: WorkerSourceLabels): Promise<PairedWorkerReceipt> {
    id.parse(controllerServerId); id.parse(controllerDeviceId); pairedWorkerCommand.parse(input); assertRoute();
    if (input.executionServerId !== this.nodeId) throw new Error("The executing service identity changed.");
    const previous = this.#active.get(input.workerId);
    const action = (previous ?? Promise.resolve()).catch(() => {}).then(() => this.#apply(controllerServerId, controllerDeviceId, input, assertRoute, desktopDeviceId, source));
    this.#active.set(input.workerId, action);
    try { return await action; }
    finally { if (this.#active.get(input.workerId) === action) this.#active.delete(input.workerId); }
  }

  commandReceipt(controllerServerId: string, controllerDeviceId: string, command: PairedWorkerCommand, desktopDeviceId?: string): PairedWorkerReceipt | null {
    const store = this.settings.store, sessionId = pairedSessionId(controllerServerId, controllerDeviceId, command.workerId);
    if (command.executionServerId !== this.nodeId || command.kind !== "open" && command.sessionId !== sessionId) throw new Error("The executing Worker identity changed.");
    const binding = incomingPairedWorker(store, sessionId);
    if (!binding) return null;
    if (binding.controllerServerId !== controllerServerId || binding.controllerDeviceId !== controllerDeviceId || binding.desktopDeviceId !== desktopDeviceId
      || binding.open.goalId !== command.goalId || binding.open.leadSessionId !== command.leadSessionId || binding.open.workerId !== command.workerId) {
      throw new Error("Worker not found for the calling device.");
    }
    if (!binding.sessionId) return this.#closedOpening(binding, command) ?? null;
    const base = { sessionId, workerId: command.workerId, operationId: command.operationId };
    if (command.kind === "release" || command.kind === "archive") {
      const retired = store.findSetting<{ operationId?: string; state: "released" | "archived" }>("service", retiredScope, command.workerId)?.value;
      return retired?.operationId === command.operationId && retired.state === (command.kind === "archive" ? "archived" : "released") ? { ...base, state: retired.state } : null;
    }
    this.#assertAuthority(binding, true);
    if (binding.state !== "ready" || command.kind === "open" && operationBodyHash(binding.open) !== operationBodyHash(command)) return null;
    if (command.kind === "stop") {
      const saved = store.findSetting<ExecutionInterruptReceipt>("service", sessionId, interruptKey(command.operationId))?.value;
      if (!saved) return null;
      if (saved.queueItemId !== "" || saved.commandHash !== operationBodyHash(command)) throw new Error("The original Worker stop receipt changed.");
      return { ...base, state: "ready", stopOutcome: saved.stopOutcome };
    }
    const message = command.kind === "open" ? command.initialTask : command.message;
    if (!message) return { ...base, state: "ready" };
    const operationId = pairedWorkerId("paired-input", controllerServerId, controllerDeviceId, command.workerId, command.operationId);
    const op = store.findOperation<{ sessionId: string; queueItemId: string }>(operationId);
    if (op?.kind !== "service_send_input" || op.status !== "completed" || op.response?.sessionId !== sessionId
      || !op.body || typeof op.body !== "object" || !("prompt" in op.body) || !op.body.prompt || typeof op.body.prompt !== "object"
      || !("text" in op.body.prompt) || op.body.prompt.text !== message) return null;
    const item = store.getQueueItem(op.response.queueItemId);
    if (item.sessionId !== sessionId || item.operationId !== operationId
      || store.findSetting("service", sessionId, "paired-worker-input:" + item.id)?.value !== command.operationId) return null;
    if (command.kind !== "interrupt") return { ...base, state: "ready", queueItemId: item.id };
    const saved = store.findSetting<ExecutionInterruptReceipt>("service", sessionId, interruptKey(command.operationId))?.value;
    if (!saved || saved.queueItemId !== item.id || saved.commandHash !== operationBodyHash(command)) throw new Error("The original Worker interrupt receipt changed.");
    return { ...base, state: "ready", queueItemId: item.id, stopOutcome: saved.stopOutcome };
  }

  openProfile(controllerServerId: string, controllerDeviceId: string, command: z.infer<typeof open>, desktopDeviceId?: string) {
    const binding = incomingPairedWorker(this.settings.store, pairedSessionId(controllerServerId, controllerDeviceId, command.workerId));
    if (binding?.state !== "ready" || !binding.sessionId) throw new Error("The executing Worker is unavailable.");
    const receipt = this.commandReceipt(controllerServerId, controllerDeviceId, command, desktopDeviceId);
    if (receipt?.state !== "ready") throw new Error("The original opening receipt is unavailable.");
    return { receipt, profile: binding.openedProfile };
  }

  boundProfile(controllerServerId: string, controllerDeviceId: string, query: PairedWorkerBoundProfileQuery, desktopDeviceId?: string) {
    const binding = incomingPairedWorker(this.settings.store, pairedSessionId(controllerServerId, controllerDeviceId, query.workerId));
    if (!binding || query.executionServerId !== this.nodeId || binding.sessionId !== query.sessionId
      || binding.open.goalId !== query.goalId || binding.open.leadSessionId !== query.leadSessionId || binding.open.workerId !== query.workerId) {
      throw new Error("The executing Worker does not match the requested opening.");
    }
    return this.openProfile(controllerServerId, controllerDeviceId, binding.open, desktopDeviceId);
  }

  interruptPlan(controllerServerId: string, controllerDeviceId: string, query: PairedWorkerInterruptQuery, desktopDeviceId?: string): PairedWorkerInterruptPlan {
    const { sessionId } = query, store = this.settings.store;
    const binding = incomingPairedWorker(store, sessionId);
    if (!this.host.abort || binding?.state !== "ready" || sessionId !== pairedSessionId(controllerServerId, controllerDeviceId, query.workerId)
      || binding.sessionId !== sessionId || binding.controllerServerId !== controllerServerId || binding.controllerDeviceId !== controllerDeviceId
      || binding.desktopDeviceId !== desktopDeviceId || binding.open.goalId !== query.goalId || binding.open.leadSessionId !== query.leadSessionId
      || binding.open.workerId !== query.workerId || query.executionServerId !== this.nodeId) throw new Error("The original Worker cannot accept an interrupt.");
    this.#assertAuthority(binding, false, true);
    const items = store.listQueueItems({ sessionId, states: ["backend_accepted", "dispatching"], limit: 2 });
    const item = items.length === 1 ? items[0] : undefined;
    if (!item?.attemptId || !originalPrompt(store, item) || store.hasNativeSteerForInput(item)) return { target: null };
    const run = store.getRun(item.runId).descriptor, attempt = store.getAttempt(item.attemptId).descriptor;
    const assignment = store.findSetting<string>("service", sessionId, "paired-worker-input:" + item.id)?.value;
    if (!assignment || run.sessionId !== sessionId || run.source !== "system" || run.parentRunId || run.activeAttemptId !== attempt.id
      || attempt.runId !== run.id || attempt.endedAt !== undefined || item.operationId !== pairedWorkerId("paired-input", controllerServerId, controllerDeviceId, query.workerId, assignment)) {
      return { target: null };
    }
    this.assertExecution(binding);
    return { target: { assignmentOperationId: assignment, queueItemId: item.id, runId: run.id, attemptId: attempt.id } };
  }

  async turnActivity(controllerServerId: string, controllerDeviceId: string, query: PairedWorkerActivityQuery, signal: AbortSignal, desktopDeviceId?: string) {
    if (query.executionServerId !== this.nodeId) throw new Error("The executing service identity changed.");
    const readings = await Promise.all(query.workers.map(async ({ workerId, sessionId }) => {
      if (sessionId !== pairedSessionId(controllerServerId, controllerDeviceId, workerId)) return;
      const current = () => {
        const binding = incomingPairedWorker(this.settings.store, sessionId);
        if (binding?.state !== "ready" || binding.controllerServerId !== controllerServerId || binding.controllerDeviceId !== controllerDeviceId
          || binding.desktopDeviceId !== desktopDeviceId || binding.open.workerId !== workerId || binding.open.goalId !== query.goalId
          || binding.open.leadSessionId !== query.leadSessionId || binding.sessionId !== sessionId) return false;
        this.#assertAuthority(binding, true);
        return true;
      };
      try {
        if (!current()) return;
        const running = await this.host.readLiveTurnRunning?.(sessionId, signal);
        if (running !== undefined && current()) return { workerId, sessionId, running };
      } catch { /* An unavailable or retired Session has no current observation. */ }
    }));
    signal.throwIfAborted();
    return { workers: readings.filter(reading => reading !== undefined) };
  }

  settlement(controllerServerId: string, controllerDeviceId: string, input: PairedWorkerSettlementQuery, desktopDeviceId?: string): z.infer<typeof pairedWorkerSettlement> {
    const store = this.settings.store, binding = incomingPairedWorker(store, input.sessionId);
    if (!binding || binding.state !== "ready" || binding.controllerServerId !== controllerServerId || binding.controllerDeviceId !== controllerDeviceId
      || binding.desktopDeviceId !== desktopDeviceId || binding.open.workerId !== input.workerId || binding.open.goalId !== input.goalId
      || binding.open.leadSessionId !== input.leadSessionId || binding.sessionId !== input.sessionId || input.executionServerId !== this.nodeId) {
      throw new Error("Worker not found for the calling device.");
    }
    if (store.findSetting("service", input.sessionId, "paired-worker-input:" + input.queueItemId)?.value !== input.operationId) {
      throw new Error("The Worker input does not belong to this assignment.");
    }
    let item = store.getQueueItem(input.queueItemId);
    const queuedBy = pairedWorkerId("paired-input", controllerServerId, controllerDeviceId, input.workerId, input.operationId);
    if (item.operationId !== queuedBy || item.sessionId !== input.sessionId) throw new Error("The original Worker input changed.");
    this.#assertAuthority(binding, true);
    const manual = manualReportAttempts(store, input.sessionId, manualKey(item.id)).at(-1);
    if (manual) return { ...input, state: "manual", requestId: manual };
    if (!originalPrompt(store, item)) return { ...input, state: "changed" };
    const assignedBackendGeneration = store.findSetting<number>("service", input.sessionId, "paired-worker-dispatch:" + item.id)?.value
      ?? binding.modelComputer?.backendGeneration ?? binding.open.project.backendGeneration;
    // Follow only service-authored automatic continuations of this exact input.
    // A user retry, steer or separate turn has no authority over its reply.
    for (let depth = 0; depth < 32; depth++) {
      const run = store.getRun(item.runId).descriptor;
      if (run.sessionId !== input.sessionId || depth === 0 && (run.source !== "system" || run.parentRunId !== undefined)) {
        throw new Error("The original Worker Run changed.");
      }
      if (item.backendInstanceGeneration !== undefined && item.backendInstanceGeneration !== assignedBackendGeneration) return { ...input, state: "changed" };
      if (store.hasNativeSteerForInput(item)) return { ...input, state: "changed" };
      const child = store.findRunByParentId(run.id)?.descriptor;
      if (child?.sessionId === input.sessionId) {
        const next = store.findQueueItemByRunId(input.sessionId, child.id);
        const op = next && store.findOperation(next.operationId);
        if (next && op?.status === "completed" && op.body && typeof op.body === "object"
          && (child.source === "system" && next.body.automaticContinuation?.sourceRunId === run.id && originalPrompt(store, next)
            || op.kind === "context_overflow_replay" && "sourceRunId" in op.body && op.body.sourceRunId === run.id
              && "sourceQueueItemId" in op.body && op.body.sourceQueueItemId === item.id)) {
          item = next; continue;
        }
      }
      if (item.state === "cancelled") return { ...input, state: "removed" };
      if (store.findSetting("session", input.sessionId, "provider.group-error:" + run.id)) return { ...input, state: "pending" };
      if (item.state === "failed" && (run.state === "aborted" || run.state === "failed")) return { ...input, state: "failed" };
      if (item.state !== "completed" || run.state !== "completed" || !item.attemptId || run.activeAttemptId !== item.attemptId) return { ...input, state: "pending" };
      const attempt = store.getAttempt(item.attemptId).descriptor;
      if (attempt.runId !== run.id || attempt.endedAt === undefined) return { ...input, state: "pending" };
      const [last] = store.listVisibleSessionConversation(input.sessionId, { order: "desc", limit: 1,
        assistantAttempt: { runId: run.id, attemptId: attempt.id, generation: attempt.generation, includeDeltas: false, completedQueueOperationId: item.operationId } });
      if (!last || last.payload.type !== "message_complete" || last.payload.blocks.some(block => block.kind === "tool_call")) return { ...input, state: "no_reply" };
      const body = sessionReferenceMessage(last, Infinity)?.content.slice(-8_000).replace(/^[\uDC00-\uDFFF]/u, "");
      return body ? { ...input, state: "reply", body, messageId: last.id } : { ...input, state: "no_reply" };
    }
    return { ...input, state: "pending" };
  }

  assertExecution(binding: IncomingPairedWorker): void {
    this.#assertAuthority(binding, false);
  }

  #assertConfiguration(binding: IncomingPairedWorker): void {
    const active = binding.relocatedRuntime;
    const project = active ? { ...binding.open.project, effort: active.effort, fastMode: active.fastMode || undefined } : binding.open.project;
    assertWorkerConfiguration(project, this.settings.store.getSession(binding.sessionId!).descriptor, active ?? binding.modelComputer);
  }

  #assertAuthority(binding: IncomingPairedWorker, receiptOnly: boolean, queueAdmission = false): void {
    const project = binding.open.project, policies = this.settings.snapshot().value;
    const provider = policies.providers.find(row => row.backendId === project.backendId && row.providerId === project.providerId);
    const target = this.settings.store.getTarget(project.targetId), backend = this.settings.store.getBackend(project.backendId).descriptor;
    const model = backend.models.find(model => model.providerId === project.providerId && model.modelId === project.modelId);
    if (project.serverId !== this.nodeId || !policies.remoteControlEnabled || policies.generation !== binding.computerGeneration
      || !provider?.enabled || provider.generation !== binding.providerGeneration || !this.settings.allowsModel(project.backendId, project.providerId, project.modelId)
      || target.revision.toString() !== project.targetRevision || target.descriptor.backendId !== project.backendId
      || !target.descriptor.trusted || target.descriptor.remoteWorkspace || isTargetDeleted(target)
      || backend.health === "unavailable" || !receiptOnly && !binding.relocatedRuntime && backend.instanceGeneration !== project.backendGeneration
        && !this.#runtimeHandoffs.ownsPending(binding) && !this.#runtimeHandoffs.admitsColdWorker(binding, queueAdmission)
      || !model) {
      throw new Error("The executing project's trust, model or native authority changed.");
    }
    if (project.partner) {
      if (!this.partners) {
        if (!receiptOnly && !binding.sessionId) throw new WorkerAdmissionUnavailable("Partner Workers are unavailable on this execution computer.");
        if (!receiptOnly) throw new Error("Partner Workers are unavailable on this execution computer.");
      } else if (!receiptOnly && !binding.sessionId) {
        try {
          this.partners.captureForExecution({ id: project.partner.id, profileVersion: project.partner.profileVersion }, project.targetId, project.backendId);
        } catch (error) {
          throw new WorkerAdmissionUnavailable(error instanceof Error ? error.message : "The selected Partner is unavailable.");
        }
      } else if (!receiptOnly && !this.partners.pairedWorkerEligible(binding)) {
        throw new Error("The executing Worker's bound Partner is no longer available.");
      }
    }
    const modes = backend.capabilities.get("permission.modes");
    if (!receiptOnly && !binding.sessionId && (project.effort !== undefined && (backend.capabilities.get("model.effort")?.supported !== true || !model.thinkingLevels.includes(project.effort))
      || project.fastMode && (backend.capabilities.get("model.fast_mode")?.supported !== true || !supportsModelSpeed(model, project.fastMode))
      || project.permissionMode && (!modes?.supported || !modes.options?.includes(project.permissionMode)))) {
      throw new WorkerAdmissionUnavailable("The executing Backend no longer offers the selected Worker options.");
    }
    if (binding.sessionId) {
      const session = this.settings.store.getSession(binding.sessionId).descriptor;
      const active = binding.relocatedRuntime, originalNative = active?.binding ?? binding.nativeBinding;
      const sameNative = originalNative ? originalNative.opaqueRef === session.binding.opaqueRef
        && originalNative.nativeSessionId === session.binding.nativeSessionId : session.binding.generation === binding.sessionGeneration;
      const computer = binding.modelComputer;
      if (session.archived || session.deletedAt !== undefined || session.backendId !== (active?.backendId ?? computer?.backendId ?? backend.id)
        || session.targetId !== project.targetId || !sameNative) {
        throw new Error("The executing Worker's original Session is unavailable.");
      }
      if (active) {
        if (!receiptOnly) {
          const { binding: _native, ...route } = active;
          const source = this.#runtimeHandoffs.groupSource({ ...route, memberKey: route.sourceKey });
          const offline = queueAdmission && source?.kind === "device" && !source.available && source.remotelyEnabled
            && source.models.some(model => model.modelId === route.modelId);
          if (!offline && operationBodyHash(this.#runtimeHandoffs.currentRoute(route)) !== operationBodyHash(route)) throw new Error("The executing Worker's selected model computer changed.");
        }
      } else if (computer) {
        const selected = this.#modelComputer(this.settings.store.getSession(binding.sessionId), project, queueAdmission || receiptOnly ? computer.memberKey : undefined);
        if (selected.memberKey !== computer.memberKey || selected.backendId !== computer.backendId || selected.providerId !== computer.providerId
          || selected.modelId !== computer.modelId || !receiptOnly && (computer.nativeBackendGeneration !== undefined && selected.nativeBackendGeneration !== computer.nativeBackendGeneration
            || selected.backendGeneration !== computer.backendGeneration && !this.#runtimeHandoffs.admitsColdWorker(binding, queueAdmission))) {
          throw new Error("The executing Worker's original model computer changed.");
        }
      }
    }
  }

  #modelComputer(session: StoredSession, project: PairedWorkerProject, queuedDeviceMember?: string): NonNullable<IncomingPairedWorker["modelComputer"]> {
    const groups = this.host.collaborationGroupForSession?.(session.descriptor, queuedDeviceMember);
    const selection = groups?.collaborationBinding(session.descriptor, project);
    if (!groups || groups.ownerKey !== this.nodeId || !selection || groups.snapshot(selection.group).ownerNodeId !== undefined) {
      throw new Error("The execution computer has not approved this native model route.");
    }
    const source = this.#runtimeHandoffs.groupSource(selection);
    return { memberKey: selection.memberKey, backendId: selection.backendId, providerId: selection.providerId, modelId: selection.modelId,
      ...(source?.kind === "device" && source.nativeBackendInstanceGeneration !== undefined && { nativeBackendGeneration: source.nativeBackendInstanceGeneration }),
      backendGeneration: this.settings.store.getBackend(selection.backendId).descriptor.instanceGeneration };
  }

  #closedOpening(binding: IncomingPairedWorker, command: PairedWorkerCommand): PairedWorkerReceipt | undefined {
    if (command.kind !== "open" || binding.sessionId || (!binding.openingRejected && binding.state !== "opening")
      || operationBodyHash(binding.open) !== operationBodyHash(command)) return;
    const operationId = pairedWorkerId("paired-open", binding.controllerServerId, binding.controllerDeviceId, command.workerId);
    const sessionId = serviceSessionIdForOperation(operationId);
    if (!binding.openingRejected) {
      if (!this.host.isPrivateSessionCreationClosed?.(operationId, sessionId)) return;
      this.settings.store.transaction(store => {
        store.setSetting("service", incomingScope, command.workerId, { ...binding, state: "released", openingRejected: true } satisfies IncomingPairedWorker);
        this.host.releasePrivateSessionCreationReceipt?.(operationId, sessionId);
      });
    }
    return { workerId: command.workerId, operationId: command.operationId, sessionId, state: "released" };
  }

  async #apply(controllerServerId: string, controllerDeviceId: string, input: PairedWorkerCommand,
    assertRoute: () => void, desktopDeviceId?: string, source?: WorkerSourceLabels): Promise<PairedWorkerReceipt> {
    assertRoute();
    const store = this.settings.store;
    const expectedSession = pairedSessionId(controllerServerId, controllerDeviceId, input.workerId);
    if (input.kind !== "open" && input.sessionId !== expectedSession) throw new Error("The executing Worker identity does not match.");
    const retired = store.findSetting<{ sessionId: string; leadSessionId: string; goalId: string; desktopDeviceId?: string; state: "archived" | "released" }>("service", retiredScope, input.workerId)?.value;
    if (retired) {
      if (retired.sessionId !== expectedSession || retired.desktopDeviceId !== desktopDeviceId || retired.leadSessionId !== input.leadSessionId || retired.goalId !== input.goalId
        || input.kind !== "archive" && input.kind !== "release" || input.kind === "archive" && retired.state === "released") throw new Error("The Worker has been released.");
      return { sessionId: expectedSession, workerId: input.workerId, operationId: input.operationId, state: retired.state };
    }
    const read = () => store.findSetting<IncomingPairedWorker>("service", incomingScope, input.workerId)?.value;
    const write = (value: IncomingPairedWorker) => store.setSetting("service", incomingScope, input.workerId, value);
    let binding = read();
    if (binding && (binding.controllerServerId !== controllerServerId || binding.controllerDeviceId !== controllerDeviceId || binding.desktopDeviceId !== desktopDeviceId
      || binding.open.goalId !== input.goalId || binding.open.leadSessionId !== input.leadSessionId)) throw new Error("Worker not found for the calling device.");
    if (input.kind === "open") {
      const closed = binding && this.#closedOpening(binding, input);
      if (closed) return closed;
      if (binding && (operationBodyHash(binding.open) !== operationBodyHash(open.parse(input)) || binding.state === "released" || binding.state === "archived")) {
        throw new Error("The original Worker opening no longer matches.");
      }
      if (!binding) {
        const policies = this.settings.snapshot().value;
        const provider = policies.providers.find(row => row.backendId === input.project.backendId && row.providerId === input.project.providerId);
        binding = { controllerServerId, controllerDeviceId, ...(desktopDeviceId && { desktopDeviceId }),
          ...(source && { source: { deviceName: source.deviceName.trim().slice(0, 200), leadTitle: source.leadTitle.trim().slice(0, 200) } }),
          open: open.parse(input), computerGeneration: policies.generation,
          providerGeneration: provider?.generation ?? 0, state: "opening" };
        const reserved = binding;
        const admitted = store.transaction(() => {
          let admission = reserved;
          try {
            this.assertExecution(reserved);
            const incoming = activeIncomingWorkers(store);
            const local = store.listCollaborationWorkers().filter(worker => !worker.runtimeReleased && worker.status !== "stopped" && worker.status !== "archived");
            const limits = this.settings.limits();
            if (incoming.length >= limits.total || incoming.filter(item => item.controllerDeviceId === controllerDeviceId
              && item.controllerServerId === controllerServerId).length >= limits.perDevice || incoming.length + local.length >=
              new RuntimeGovernanceSettingsRepository({ store }).collaboration().workerHardLimit) {
              throw new WorkerAdmissionUnavailable("The executing computer's Worker capacity is full.");
            }
          } catch (error) {
            if (!(error instanceof WorkerAdmissionUnavailable) || store.findSession(expectedSession)
              || store.findOperation(pairedWorkerId("paired-open", controllerServerId, controllerDeviceId, input.workerId))) throw error;
            admission = { ...reserved, state: "released", openingRejected: true };
          }
          write(admission);
          store.setSetting("service", expectedSession, sessionBindingKey, input.workerId);
          return admission.state === "opening";
        });
        if (!admitted) return { workerId: input.workerId, operationId: input.operationId, sessionId: expectedSession, state: "released" };
      }
      let original = binding;
      const current = () => { assertRoute(); this.#assertAuthority(original, false, original.state === "ready"); };
      current();
      if (!binding.sessionId) {
        const operationId = pairedWorkerId("paired-open", controllerServerId, controllerDeviceId, input.workerId);
        if (input.project.workingDirectory !== undefined && !original.workspace) {
          if (store.findOperation(operationId) || store.findSession(expectedSession)) throw new Error("The original Worker directory is unconfirmed.");
          let plan: WorkerWorkspacePlan | undefined;
          try {
            if (this.host.supportsLocalWorkerWorkspace?.()) {
              if (input.project.directoryFingerprint) {
                const review = await reviewPairedWorkerDirectory(store, input.project, input.project.workingDirectory, current);
                if (review.fingerprint === input.project.directoryFingerprint) plan = review.plan;
              } else {
                plan = await planWorkerWorkspace({ store, target: store.getTarget(input.project.targetId).descriptor,
                  request: { workingDirectory: input.project.workingDirectory, createWorktree: false } });
              }
            }
          } catch { /* No native creation was dispatched. Record a definite refusal after rechecking the owner. */ }
          current();
          if (!plan) {
            write({ ...original, state: "released", openingRejected: true });
            return { workerId: input.workerId, operationId: input.operationId, sessionId: expectedSession, state: "released" };
          }
          original = { ...original, workspace: { ...plan, pinProjectDirectory: true } };
          write(original);
        }
        const adopt = (database: OperationalStore, session: StoredSession, modelComputer?: IncomingPairedWorker["modelComputer"]) => {
          current();
          assertWorkerConfiguration(input.project, session.descriptor, modelComputer);
          const { generation, opaqueRef, nativeSessionId } = session.descriptor.binding;
          const created = session.descriptor;
          const directory = original.workspace && readWorkerWorkspaceBinding(database, created.id);
          if (original.workspace && directory?.path !== original.workspace.realDirectory) throw new Error("The executing Worker adopted a different directory.");
          const profile = openedProfile.safeParse({ workingDirectory: directory?.path ?? created.worktree?.path ?? database.getTarget(created.targetId).descriptor.workspaceRoot,
            ...(created.effort === undefined ? {} : { effort: created.effort }), fastMode: created.fastMode, permissionMode: created.permissionMode });
          write({ ...original, state: "ready", sessionId: session.descriptor.id, sessionGeneration: generation,
            ...(modelComputer ? { modelComputer } : {}),
            ...(profile.success ? { openedProfile: profile.data } : {}),
            nativeBinding: { opaqueRef, ...(nativeSessionId === undefined ? {} : { nativeSessionId }) } });
          database.setSetting("service", session.descriptor.id, sessionBindingKey, input.workerId);
        };
        const releasePartner = input.project.partner && this.partners
          ? this.partners.preparePairedWorker(expectedSession, input.project.partner, input.project.targetId, input.project.backendId, current)
          : undefined;
        try {
          await this.host.createServiceSession({ operationId, workerWorkspace: original.workspace,
            serviceKind: "collaboration", targetId: input.project.targetId, title: input.label, providerId: input.project.providerId,
            modelId: input.project.modelId, effort: input.project.effort, fastMode: input.project.fastMode ?? false,
            planMode: false, permissionMode: input.project.permissionMode ?? "ask", assertServiceScope: current,
            appendSystemPrompt: `You are the ${input.role} Worker (${input.workerId}) for a Goal on another paired computer. Use the collaboration tools to read the original Lead. Your final reply to an assigned turn is automatically reported. Only the root Worker can explicitly report with send_to_lead. ${WORKER_QUESTION_DENIAL}`,
            onGroupWorkerAdmitted: (database, session) => adopt(database, session, this.#modelComputer(session, input.project)),
            onPairedWorkerAdmitted: (database, session) => { if (!read()?.sessionId) adopt(database, session); } });
        } catch (error) {
          const currentBinding = read();
          const rejected = currentBinding && this.#closedOpening(currentBinding, input);
          if (rejected) return rejected;
          throw error;
        } finally {
          releasePartner?.();
        }
        binding = read();
      }
    }
    const sessionId = binding?.sessionId ?? expectedSession;
    const base = { workerId: input.workerId, operationId: input.operationId, sessionId };
    if (input.kind === "release" || input.kind === "archive") {
      if (input.kind === "archive" && binding?.state === "released") throw new Error("The Worker was released without a stop receipt.");
      if (binding?.state === "archived") return { ...base, state: "archived" };
      if (input.kind === "archive") {
        const opening = store.findOperation(pairedWorkerId("paired-open", controllerServerId, controllerDeviceId, input.workerId));
        if (opening?.status === "started") throw new Error("[REMOTE_AGENT_WORKER_UNCLOSED] The original native creation outcome is unconfirmed.");
        if (store.findSession(sessionId)) {
          if (!binding?.sessionId) throw new Error("[REMOTE_AGENT_WORKER_UNCLOSED] Native Worker ownership is unconfirmed.");
          try {
            this.#assertAuthority(binding, false, this.host.isSessionActive?.(sessionId) === false);
            this.host.assertSessionLifecycleIdle(sessionId);
            await this.host.closeIfActive(sessionId); assertRoute();
            this.#assertAuthority(binding, false, this.host.isSessionActive?.(sessionId) === false); this.host.assertSessionLifecycleIdle(sessionId);
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            if (detail.includes("[REMOTE_AGENT_WORKER_UNCLOSED]")) throw error;
            throw new Error(`[REMOTE_AGENT_WORKER_UNCLOSED] ${detail}`);
          }
        }
      }
      const state = input.kind === "archive" ? "archived" : "released";
      store.transaction(() => {
        if (binding) write({ ...binding, state });
        const session = binding?.sessionId && store.findSession(binding.sessionId)?.descriptor;
        if (session) store.appendEvent({ id: randomUUID(), sessionId, backendId: session.backendId, targetId: session.targetId,
          generation: session.binding.generation, traceId: input.operationId, emittedAt: Date.now(), payload: { type: "session_changed" } });
        store.setSetting("service", retiredScope, input.workerId, { sessionId, goalId: input.goalId, leadSessionId: input.leadSessionId, state,
          operationId: input.operationId, ...(desktopDeviceId && { desktopDeviceId }) });
      });
      return { ...base, state };
    }
    if (!binding?.sessionId) throw new Error("The original Worker Session is unavailable.");
    const current = () => {
      assertRoute(); const now = read();
      if (!now || now.sessionId !== sessionId || now.state !== "ready") throw new Error("The Worker has been released.");
      this.#assertAuthority(now, false, true);
      this.#assertConfiguration(now);
    };
    current();
    if (input.kind === "stop") {
      const previous = this.commandReceipt(controllerServerId, controllerDeviceId, input, desktopDeviceId);
      if (previous) return previous;
      const commandHash = operationBodyHash(input);
      const target = input.plan.target;
      store.setSetting("service", sessionId, interruptKey(input.operationId), {
        commandHash, queueItemId: "", stopOutcome: target ? "unconfirmed" : "not_running"
      } satisfies ExecutionInterruptReceipt);
      if (target && this.host.abort) {
        const assertTarget = () => {
          current();
          this.assertExecution(read()!);
          const observed = this.interruptPlan(controllerServerId, controllerDeviceId, { ...base, kind: "interrupt_target", goalId: input.goalId,
            leadSessionId: input.leadSessionId, executionServerId: input.executionServerId }, desktopDeviceId);
          if (operationBodyHash(observed) !== operationBodyHash(input.plan)) throw new Error("The original assigned Attempt is no longer current.");
        };
        try {
          assertTarget();
          await this.host.abort(sessionId, target.runId, assertTarget);
          const run = store.getRun(target.runId).descriptor;
          store.setSetting("service", sessionId, interruptKey(input.operationId), {
            commandHash, queueItemId: "",
            stopOutcome: run.activeAttemptId === target.attemptId && run.state === "aborted" ? "stopped" : "requested"
          } satisfies ExecutionInterruptReceipt);
        } catch { /* Never repeat an unconfirmed native stop; preserve the original stop receipt. */ }
      }
      current();
      const receipt = this.commandReceipt(controllerServerId, controllerDeviceId, input, desktopDeviceId);
      if (!receipt) throw new Error("The Worker stop command has no original receipt.");
      return receipt;
    }
    const message = input.kind === "open" ? input.initialTask : input.message;
    if (!message) return { ...base, state: "ready" };
    const interrupt = input.kind === "interrupt" ? input : undefined;
    if (interrupt) {
      const previous = this.commandReceipt(controllerServerId, controllerDeviceId, interrupt, desktopDeviceId);
      if (previous) return previous;
    }
    const queueOperation = pairedWorkerId("paired-input", controllerServerId, controllerDeviceId, input.workerId, input.operationId);
    const admitted = this.host.enqueueServiceInput({ operationId: queueOperation, sessionId, source: "system",
      prompt: { text: message, images: [], files: [], mentions: [], disposition: "prompt" }, onAdmitted: (database, result) => {
        current(); database.setSetting("service", sessionId, "paired-worker-input:" + result.queueItemId, input.operationId);
        if (interrupt) database.setSetting("service", sessionId, interruptKey(input.operationId), {
          commandHash: operationBodyHash(interrupt), queueItemId: result.queueItemId, stopOutcome: interrupt.plan.target ? "unconfirmed" : "not_running"
        } satisfies ExecutionInterruptReceipt);
      } });
    if (interrupt) {
      const target = interrupt.plan.target;
      if (target && !admitted.replayed && this.host.abort) {
        const assertTarget = () => {
          current();
          this.assertExecution(read()!);
          const observed = this.interruptPlan(controllerServerId, controllerDeviceId, { ...base, kind: "interrupt_target", goalId: input.goalId,
            leadSessionId: input.leadSessionId, executionServerId: input.executionServerId }, desktopDeviceId);
          if (operationBodyHash(observed) !== operationBodyHash(interrupt.plan)) throw new Error("The original assigned Attempt is no longer current.");
        };
        try {
          assertTarget();
          await this.host.abort(sessionId, target.runId, assertTarget);
          const run = store.getRun(target.runId).descriptor;
          store.setSetting("service", sessionId, interruptKey(input.operationId), { commandHash: operationBodyHash(interrupt), queueItemId: admitted.value.queueItemId,
            stopOutcome: run.activeAttemptId === target.attemptId && run.state === "aborted" ? "stopped" : "requested" } satisfies ExecutionInterruptReceipt);
        } catch { /* The replacement already owns its queue item. Never repeat an unconfirmed native stop. */ }
      }
      current();
      const receipt = this.commandReceipt(controllerServerId, controllerDeviceId, interrupt, desktopDeviceId);
      if (!receipt) throw new Error("The replacement Worker assignment has no original receipt.");
      return receipt;
    }
    current();
    return { ...base, state: "ready", queueItemId: admitted.value.queueItemId };
  }
}
