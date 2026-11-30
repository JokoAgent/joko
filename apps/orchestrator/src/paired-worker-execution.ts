import { createHash } from "node:crypto";
import { z } from "zod";
import { create } from "@bufbuild/protobuf";
import { ForwardPairedWorkerToolRequestSchema } from "@joko/contracts";
import type { PairedWorkerToolForwarder } from "@joko/device-peer";
import type { BridgeToolCallContext } from "./mcp-router.js";
import { isTargetDeleted, operationBodyHash, type OperationalStore, type QueueItemRecord, type StoredSession } from "@joko/store";
import type { HostedAgentSettings } from "./hosted-agent-settings.js";
import { RuntimeGovernanceSettingsRepository } from "./runtime-governance-settings.js";
import { serviceSessionIdForOperation, type SessionHost } from "./session-host.js";
import { sessionReferenceMessage } from "./session-reference-text.js";

const id = z.string().min(1).max(256).refine(value => !/[\0\r\n]/u.test(value));
const text = z.string().trim().min(1).max(32_000);
const revision = z.string().regex(/^[1-9]\d{0,18}$/u);
export const pairedWorkerProject = z.strictObject({ serverId: id, targetId: id, targetRevision: revision, backendId: id,
  backendGeneration: z.number().int().nonnegative().safe(), providerId: id, modelId: id });
const owner = { workerId: id, goalId: id, leadSessionId: id, executionServerId: id, operationId: id };
const open = z.strictObject({ ...owner, kind: z.literal("open"), project: pairedWorkerProject,
  label: z.string().trim().min(1).max(64), role: z.string().trim().min(1).max(128), initialTask: z.string().trim().max(32_000) });
export const pairedWorkerCommand = z.discriminatedUnion("kind", [open,
  z.strictObject({ ...owner, kind: z.literal("send"), sessionId: id, message: text }),
  z.strictObject({ ...owner, kind: z.literal("release"), sessionId: id }),
  z.strictObject({ ...owner, kind: z.literal("archive"), sessionId: id })]);
export const pairedWorkerReceipt = z.strictObject({ workerId: id, sessionId: id, operationId: id,
  state: z.enum(["ready", "released", "archived"]), queueItemId: id.optional() });
export const pairedWorkerSettlementQuery = z.strictObject({ ...owner, sessionId: id, queueItemId: id });
export const pairedWorkerReceiptQuery = z.strictObject({ kind: z.literal("command_receipt"), command: pairedWorkerCommand });
export const pairedWorkerReceiptObservation = z.strictObject({ receipt: pairedWorkerReceipt.nullable() });
export const pairedWorkerSettlement = z.discriminatedUnion("state", [
  pairedWorkerSettlementQuery.extend({ state: z.enum(["pending", "removed", "failed", "no_reply", "changed"]) }),
  pairedWorkerSettlementQuery.extend({ state: z.literal("manual"), requestId: z.string().regex(/^[a-f0-9]{64}$/u) }),
  pairedWorkerSettlementQuery.extend({ state: z.literal("reply"), messageId: id, body: z.string().min(1).max(8_000) })
]);
export type PairedWorkerSettlementQuery = z.infer<typeof pairedWorkerSettlementQuery>;
export type PairedWorkerCommand = z.infer<typeof pairedWorkerCommand>;
export type PairedWorkerReceipt = z.infer<typeof pairedWorkerReceipt>;
export type PairedWorkerProject = z.infer<typeof pairedWorkerProject>;

const incomingScope = "paired-worker-executions-v1";
const retiredScope = "retired-paired-workers-v1";
const sessionBindingKey = "paired-worker-execution-v1";
const manualKey = (queueItemId: string) => "paired-manual-report:" + queueItemId;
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
  readonly controllerServerId: string; readonly controllerDeviceId: string;
  readonly desktopDeviceId?: string;
  readonly open: z.infer<typeof open>; readonly computerGeneration: number; readonly providerGeneration: number;
  readonly sessionId?: string; readonly sessionGeneration?: number;
  readonly nativeBinding?: { readonly opaqueRef: string; readonly nativeSessionId?: string };
  readonly openingRejected?: true;
  readonly modelComputer?: { readonly memberKey: string; readonly backendId: string; readonly backendGeneration: number; readonly providerId: string; readonly modelId: string };
  readonly state: "opening" | "ready" | "released" | "archived";
}
export function activeIncomingWorkers(store: OperationalStore): IncomingPairedWorker[] {
  return store.listSettings("service", incomingScope).map(row => row.value as IncomingPairedWorker)
    .filter(row => row.state === "opening" || row.state === "ready");
}
export function incomingPairedWorker(store: OperationalStore, sessionId: string): IncomingPairedWorker | undefined {
  const index = store.findSetting<string>("service", sessionId, sessionBindingKey);
  if (!index) return undefined;
  const owner = store.getSetting<IncomingPairedWorker>("service", incomingScope, index.value).value;
  const expected = owner.sessionId ?? pairedSessionId(owner.controllerServerId, owner.controllerDeviceId, owner.open.workerId);
  if (expected !== sessionId) throw new Error("The executing Worker binding has changed.");
  return owner;
}

/** One durable execution owner for all authenticated Device routes on this service. */
export class PairedWorkerExecution {
  readonly #active = new Map<string, Promise<unknown>>();
  #bridge?: PairedWorkerToolForwarder;
  constructor(readonly nodeId: string, readonly settings: HostedAgentSettings,
    readonly host: Pick<SessionHost, "createServiceSession" | "enqueueServiceInput" | "closeIfActive" | "assertSessionLifecycleIdle">
      & Partial<Pick<SessionHost, "collaborationGroupForSession" | "setPairedWorkerQueueGuard" | "isPrivateSessionCreationClosed" | "releasePrivateSessionCreationReceipt">>,
    readonly forwardDesktop?: (controllerDeviceId: string, desktopDeviceId: string) => PairedWorkerToolForwarder) {
    for (const binding of activeIncomingWorkers(settings.store)) {
      if (binding.state === "opening") this.#closedOpening(binding, binding.open);
    }
    host.setPairedWorkerQueueGuard?.(item => {
      const current = incomingPairedWorker(settings.store, item.sessionId);
      if (!current?.modelComputer) return;
      if (current.state === "ready") this.assertExecution(current);
      else if (settings.store.findSetting("service", item.sessionId, "paired-worker-input:" + item.id)) {
        throw new Error("The paired Worker no longer owns this queued input.");
      }
    });
  }

  bindBridge(forward: PairedWorkerToolForwarder) {
    this.#bridge = forward;
    return () => { if (this.#bridge === forward) this.#bridge = undefined; };
  }

  async forward(binding: IncomingPairedWorker, tool: string, args: Readonly<Record<string, unknown>>,
    context: BridgeToolCallContext, signal: AbortSignal) {
    const bridge = binding.desktopDeviceId === undefined ? this.#bridge : this.forwardDesktop?.(binding.controllerDeviceId, binding.desktopDeviceId);
    const store = this.settings.store;
    if (!bridge || !binding.sessionId || args["worker_id"] !== binding.open.workerId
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
    const bytes = new TextEncoder().encode(JSON.stringify(args));
    if (bytes.length > 192_000) throw new Error("Worker tool input exceeds its limit.");
    if (tool === "send_to_lead") {
      const item = store.getQueueItem(context.inputQueueItem!.id);
      if (typeof args["message"] !== "string" || !args["message"].trim() || args["message"].length > 32_000
        || Object.keys(args).some(key => key !== "worker_id" && key !== "message") || !originalPrompt(store, item)
        || store.hasNativeSteerForInput(item)) throw new Error("The native report requires the original, unmodified Lead input.");
      // The remote call can take effect before either process sees its receipt.
      store.setSetting("service", binding.sessionId, manualKey(item.id), context.effectIdentity!);
    }
    const response = await bridge(create(ForwardPairedWorkerToolRequestSchema, { workerId: binding.open.workerId, goalId: binding.open.goalId,
      leadSessionId: binding.open.leadSessionId, workerSessionId: binding.sessionId, executionServerId: this.nodeId, tool,
      argumentsJson: bytes, requestId: context.effectIdentity ?? "", assignmentOperationId: assignment }), signal);
    requireCurrent();
    if (response.resultJson.byteLength > 256_000) throw new Error("The Lead's response exceeds its limit.");
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(response.resultJson)) as unknown;
  }

  async execute(controllerServerId: string, controllerDeviceId: string, input: PairedWorkerCommand,
    assertRoute: () => void, desktopDeviceId?: string): Promise<PairedWorkerReceipt> {
    id.parse(controllerServerId); id.parse(controllerDeviceId); pairedWorkerCommand.parse(input); assertRoute();
    if (input.executionServerId !== this.nodeId) throw new Error("The executing service identity changed.");
    const previous = this.#active.get(input.workerId);
    const action = (previous ?? Promise.resolve()).catch(() => {}).then(() => this.#apply(controllerServerId, controllerDeviceId, input, assertRoute, desktopDeviceId));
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
    this.#assertAuthority(binding, true);
    const base = { sessionId, workerId: command.workerId, operationId: command.operationId };
    if (command.kind === "release" || command.kind === "archive") {
      const retired = store.findSetting<{ operationId?: string; state: "released" | "archived" }>("service", retiredScope, command.workerId)?.value;
      return retired?.operationId === command.operationId && retired.state === (command.kind === "archive" ? "archived" : "released") ? { ...base, state: retired.state } : null;
    }
    if (binding.state !== "ready" || command.kind === "open" && operationBodyHash(binding.open) !== operationBodyHash(command)) return null;
    const message = command.kind === "open" ? command.initialTask : command.message;
    if (!message) return { ...base, state: "ready" };
    const operationId = pairedWorkerId("paired-input", controllerServerId, controllerDeviceId, command.workerId, command.operationId);
    const op = store.findOperation<{ sessionId: string; queueItemId: string }>(operationId);
    if (op?.kind !== "service_send_input" || op.status !== "completed" || op.response?.sessionId !== sessionId
      || !op.body || typeof op.body !== "object" || !("prompt" in op.body) || !op.body.prompt || typeof op.body.prompt !== "object"
      || !("text" in op.body.prompt) || op.body.prompt.text !== message) return null;
    const item = store.getQueueItem(op.response.queueItemId);
    return item.sessionId === sessionId && item.operationId === operationId
      && store.findSetting("service", sessionId, "paired-worker-input:" + item.id)?.value === command.operationId ? { ...base, state: "ready", queueItemId: item.id } : null;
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
    const manual = store.findSetting<string>("service", input.sessionId, manualKey(item.id));
    if (manual) return { ...input, state: "manual", requestId: manual.value };
    if (!originalPrompt(store, item)) return { ...input, state: "changed" };
    // Follow only service-authored automatic continuations of this exact input.
    // A user retry, steer or separate turn has no authority over its reply.
    for (let depth = 0; depth < 32; depth++) {
      const run = store.getRun(item.runId).descriptor;
      if (run.sessionId !== input.sessionId || depth === 0 && (run.source !== "system" || run.parentRunId !== undefined)) {
        throw new Error("The original Worker Run changed.");
      }
      if (item.backendInstanceGeneration !== undefined && item.backendInstanceGeneration !== (binding.modelComputer?.backendGeneration ?? binding.open.project.backendGeneration)) return { ...input, state: "changed" };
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

  #assertAuthority(binding: IncomingPairedWorker, receiptOnly: boolean): void {
    const project = binding.open.project, policies = this.settings.snapshot().value;
    const provider = policies.providers.find(row => row.backendId === project.backendId && row.providerId === project.providerId);
    const target = this.settings.store.getTarget(project.targetId), backend = this.settings.store.getBackend(project.backendId).descriptor;
    if (project.serverId !== this.nodeId || !policies.remoteControlEnabled || policies.generation !== binding.computerGeneration
      || !provider?.enabled || provider.generation !== binding.providerGeneration || !this.settings.allowsModel(project.backendId, project.providerId, project.modelId)
      || target.revision.toString() !== project.targetRevision || target.descriptor.backendId !== project.backendId
      || !target.descriptor.trusted || target.descriptor.remoteWorkspace || isTargetDeleted(target)
      || backend.health === "unavailable" || !receiptOnly && backend.instanceGeneration !== project.backendGeneration
      || !backend.models.some(model => model.providerId === project.providerId && model.modelId === project.modelId)) {
      throw new Error("The executing project's trust, model or native authority changed.");
    }
    if (binding.sessionId) {
      const session = this.settings.store.getSession(binding.sessionId).descriptor;
      const originalNative = binding.nativeBinding;
      const sameNative = originalNative ? originalNative.opaqueRef === session.binding.opaqueRef
        && originalNative.nativeSessionId === session.binding.nativeSessionId : session.binding.generation === binding.sessionGeneration;
      const computer = binding.modelComputer;
      if (session.archived || session.deletedAt !== undefined || session.backendId !== (computer?.backendId ?? backend.id)
        || session.targetId !== project.targetId || !sameNative) {
        throw new Error("The executing Worker's original Session is unavailable.");
      }
      if (computer) {
        const selected = this.#modelComputer(this.settings.store.getSession(binding.sessionId), project);
        if (selected.memberKey !== computer.memberKey || selected.backendId !== computer.backendId || selected.providerId !== computer.providerId
          || selected.modelId !== computer.modelId || !receiptOnly && selected.backendGeneration !== computer.backendGeneration) {
          throw new Error("The executing Worker's original model computer changed.");
        }
      }
    }
  }

  #modelComputer(session: StoredSession, project: PairedWorkerProject): NonNullable<IncomingPairedWorker["modelComputer"]> {
    const groups = this.host.collaborationGroupForSession?.(session.descriptor);
    const selection = groups?.collaborationBinding(session.descriptor, project);
    if (!groups || groups.ownerKey !== this.nodeId || !selection || groups.snapshot(selection.group).ownerNodeId !== undefined) {
      throw new Error("The execution computer has not approved this native model route.");
    }
    return { memberKey: selection.memberKey, backendId: selection.backendId, providerId: selection.providerId, modelId: selection.modelId,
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
    assertRoute: () => void, desktopDeviceId?: string): Promise<PairedWorkerReceipt> {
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
        binding = { controllerServerId, controllerDeviceId, ...(desktopDeviceId && { desktopDeviceId }), open: open.parse(input), computerGeneration: policies.generation,
          providerGeneration: provider?.generation ?? 0, state: "opening" };
        this.assertExecution(binding);
        const reserved = binding;
        store.transaction(() => {
          const incoming = activeIncomingWorkers(store);
          const local = store.listCollaborationWorkers().filter(worker => !worker.runtimeReleased && worker.status !== "stopped" && worker.status !== "archived");
          const limits = this.settings.limits();
          if (incoming.length >= limits.total || incoming.filter(item => item.controllerDeviceId === controllerDeviceId
            && item.controllerServerId === controllerServerId).length >= limits.perDevice || incoming.length + local.length >=
            new RuntimeGovernanceSettingsRepository({ store }).collaboration().workerHardLimit) throw new Error("The executing computer's Worker capacity is full.");
          write(reserved);
          store.setSetting("service", expectedSession, sessionBindingKey, input.workerId);
        });
      }
      const original = binding;
      const current = () => { assertRoute(); this.assertExecution(original); };
      current();
      if (!binding.sessionId) {
        const adopt = (database: OperationalStore, session: StoredSession, modelComputer?: IncomingPairedWorker["modelComputer"]) => {
          current();
          const { generation, opaqueRef, nativeSessionId } = session.descriptor.binding;
          write({ ...original, state: "ready", sessionId: session.descriptor.id, sessionGeneration: generation,
            ...(modelComputer ? { modelComputer } : {}),
            nativeBinding: { opaqueRef, ...(nativeSessionId === undefined ? {} : { nativeSessionId }) } });
          database.setSetting("service", session.descriptor.id, sessionBindingKey, input.workerId);
        };
        try {
          await this.host.createServiceSession({ operationId: pairedWorkerId("paired-open", controllerServerId, controllerDeviceId, input.workerId),
            serviceKind: "collaboration", targetId: input.project.targetId, title: input.label, providerId: input.project.providerId,
            modelId: input.project.modelId, fastMode: false, planMode: false, permissionMode: "ask", assertServiceScope: current,
            appendSystemPrompt: `You are the ${input.role} Worker (${input.workerId}) for a Goal on another paired computer. Use the collaboration tools to read the original Lead. Your final reply to an assigned turn is automatically reported. Only the root Worker can explicitly report with send_to_lead.`,
            onGroupWorkerAdmitted: (database, session) => adopt(database, session, this.#modelComputer(session, input.project)),
            onPairedWorkerAdmitted: (database, session) => { if (!read()?.sessionId) adopt(database, session); } });
        } catch (error) {
          const currentBinding = read();
          const rejected = currentBinding && this.#closedOpening(currentBinding, input);
          if (rejected) return rejected;
          throw error;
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
        if (opening?.status === "started") throw new Error("The original native creation outcome is unconfirmed.");
        if (store.findSession(sessionId)) {
          if (!binding?.sessionId) throw new Error("Native Worker ownership is unconfirmed.");
          this.assertExecution(binding);
          this.host.assertSessionLifecycleIdle(sessionId);
          await this.host.closeIfActive(sessionId); assertRoute();
          this.assertExecution(binding); this.host.assertSessionLifecycleIdle(sessionId);
        }
      }
      const state = input.kind === "archive" ? "archived" : "released";
      store.transaction(() => {
        if (binding) write({ ...binding, state });
        store.setSetting("service", retiredScope, input.workerId, { sessionId, goalId: input.goalId, leadSessionId: input.leadSessionId, state,
          operationId: input.operationId, ...(desktopDeviceId && { desktopDeviceId }) });
      });
      return { ...base, state };
    }
    if (!binding?.sessionId) throw new Error("The original Worker Session is unavailable.");
    const current = () => {
      assertRoute(); const now = read();
      if (!now || now.sessionId !== sessionId || now.state !== "ready") throw new Error("The Worker has been released.");
      this.assertExecution(now);
    };
    current();
    const message = input.kind === "open" ? input.initialTask : input.message;
    if (!message) return { ...base, state: "ready" };
    const queueOperation = pairedWorkerId("paired-input", controllerServerId, controllerDeviceId, input.workerId, input.operationId);
    const admitted = this.host.enqueueServiceInput({ operationId: queueOperation, sessionId, source: "system",
      prompt: { text: message, images: [], files: [], mentions: [], disposition: "prompt" }, onAdmitted: (database, result) => {
        current(); database.setSetting("service", sessionId, "paired-worker-input:" + result.queueItemId, input.operationId);
      } });
    current();
    return { ...base, state: "ready", queueItemId: admitted.value.queueItemId };
  }
}
