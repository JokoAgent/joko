import { createHash } from "node:crypto";
import { redactSecrets, type NativeSessionBinding, type PermissionMode, type RuntimeHandoffMetrics } from "@joko/core";
import { StoreError } from "./errors.js";
import type { OperationalStore } from "./operational-store.js";
import { runtimeHandoffWorkspaceRoot } from "./worker-workspace-binding.js";

export const SESSION_RUNTIME_HANDOFF_SCOPE = "session.runtime-handoffs";
export const MAXIMUM_RUNTIME_HANDOFF_CHARACTERS = 250_000;
const RUNTIME_CREATION_SCOPE = "session.runtime-creations";
const RUNTIME_HANDOFF_PREVIEW_SCOPE = "session.runtime-handoff-previews";
const HANDOFF_PREVIEW_CHARACTERS = 2_048;
const HANDOFF_PREVIEW_JSON_BYTES = 6 * 1024;
const HANDOFF_PREVIEW_MARKER = "\n…\n";
export interface RuntimeCreationAdmission {
  readonly format: 1; readonly operationId: string; readonly operationBodyHash: string; readonly sessionId: string;
  readonly targetId: string; readonly targetRevision: string; readonly backendId: string; readonly backendInstanceGeneration: number;
  readonly workspaceRoot: string; readonly phase: "prepared" | "effect" | "closed" | "unknown";
}
export interface RuntimeHandoffProfile {
  readonly backendId: string; readonly providerId: string; readonly modelId: string;
  readonly effort?: string; readonly fastMode: boolean | "ultrafast";
}
export interface ParkedRuntimeBinding {
  readonly backendId: string; readonly binding: NativeSessionBinding;
  readonly backendInstanceGeneration: number; readonly cursor: string;
  readonly providerId?: string;
  /** Latest observed context occupancy on this exact native binding. */
  readonly contextTokens?: number;
}
export interface RuntimeHandoffSource extends ParkedRuntimeBinding {
  /** A null value records that the source had no model selected. */
  readonly modelId: string | null;
  readonly targetId: string; readonly targetRevision: string; readonly workspaceRoot: string;
  readonly realWorkspaceRoot: string;
  readonly worktreeJson: string; readonly permissionMode: PermissionMode; readonly planMode: boolean;
  readonly promptDigest: string;
  readonly nativeHistoryEmpty?: true;
}
export const RUNTIME_ROUTE_ACTORS = ["user", "agent", "fallback", "model-group", "provider-group", "config-sync", "scheduler", "unknown"] as const;
export type RuntimeRouteActor = (typeof RUNTIME_ROUTE_ACTORS)[number];

/** Private inputs to the first prompt budget on the newly selected Backend. */
export interface RuntimeSwitchContext {
  readonly hasHistory: boolean;
  /** A fresh binding has no parked context. Null means native usage was unavailable. */
  readonly parkedContextTokens?: number | null;
}

/** A Lead may change assignment text or queue work after a selection. The
 * original team, worker, sessions and execution owners must still be live. */
export interface RuntimeWorkerBinding {
  readonly workerId: string;
  readonly goalId: string;
  readonly leadSessionId: string;
  readonly leadGeneration: number;
  readonly leadBackendGeneration: number;
  readonly sessionGeneration: number;
  readonly backendGeneration: number;
}

export interface PendingRuntimeHandoff {
  /** Private binding to one paired computer or received model grant. */
  readonly modelSource?: { readonly controllerDeviceId: string; readonly key: string };
  readonly worker?: RuntimeWorkerBinding;
  /** Attribution for the eventual applied route. Never used for routing or authorization. */
  readonly routeActor?: RuntimeRouteActor;
  readonly generation: number; readonly source: "agent" | "fallback";
  readonly profile: RuntimeHandoffProfile;
  readonly phase: "pending" | "closed" | "effect" | "ready" | "unknown";
  readonly origin?: RuntimeHandoffSource;
  readonly effect?: "close" | "resume" | "create" | "fork" | "configure";
  readonly backendInstanceGeneration?: number;
  readonly binding?: NativeSessionBinding; readonly resumed?: boolean; readonly handoff?: string;
  readonly handoffMetrics?: RuntimeHandoffMetrics;
  readonly switchContext?: RuntimeSwitchContext;
  readonly fresh?: boolean;
  /** A verified same-Backend window rebuild. A temporary route must not rewrite the task default. */
  readonly windowSwitch?: { readonly targetWindow: number; readonly scope: "runtime" | "session" };
  readonly nativeProvider?: true;
  /** The original accepted input owns an automatic paired ACP account handoff and its context. */
  readonly pairedAccountQueueItemId?: string;
  /** Exactly one accepted input owns the fresh ACP session and its history. */
  readonly acpContinuation?:
    | { readonly kind: "without_media"; readonly queueItemId: string }
    | { readonly kind: "context_overflow"; readonly queueItemId: string; readonly targetWindow: number };
}
export interface RuntimeHandoffRecord {
  readonly format: 1; readonly generation: number;
  readonly parked: readonly ParkedRuntimeBinding[];
  readonly pending?: PendingRuntimeHandoff;
  /** Receipt for this control generation, independent of optional first-send text. */
  readonly adopted?: { readonly profile: RuntimeHandoffProfile; readonly binding: NativeSessionBinding };
  readonly injection?: {
    readonly generation: number; readonly binding: NativeSessionBinding; readonly text: string;
    readonly metrics?: RuntimeHandoffMetrics; readonly queueItemId?: string;
    readonly switchContext?: RuntimeSwitchContext;
    readonly modelWindow?: number;
    readonly prepared?: { readonly attemptId: string; readonly receipt: RuntimeHandoffConsumption };
  };
}
export interface RuntimeHandoffConsumption {
  readonly queueItemId: string;
  readonly preview: string;
  readonly characters: number;
  readonly metrics?: RuntimeHandoffMetrics;
}
export type RuntimeHandoffInspection = Omit<RuntimeHandoffConsumption, "queueItemId"> & { readonly consumed: boolean };
export interface RuntimeTargetAdmission {
  readonly sessionId: string; readonly targetId: string; readonly backendId: string;
  readonly generation: number; readonly backendInstanceGeneration: number; readonly workspaceRoot: string;
  readonly operationId?: string;
}

/** Private current-v1 intent, native-effect receipts and parked ownership. */
export class SessionRuntimeHandoffStore {
  constructor(readonly store: OperationalStore) {}
  admitsTarget(input: RuntimeTargetAdmission): boolean {
    const target = this.store.getTarget(input.targetId), backend = this.store.getBackend(input.backendId).descriptor;
    if (!target.descriptor.trusted || target.descriptor.remoteWorkspace !== undefined
      || backend.instanceGeneration !== input.backendInstanceGeneration) return false;
    let session;
    try { session = this.store.getSession(input.sessionId).descriptor; } catch { /* Creation is admitted by its durable Operation below. */ }
    if (session !== undefined) {
      if (session.targetId !== input.targetId || session.deletedAt !== undefined || session.archived || session.remoteWorkspace !== undefined
        || runtimeHandoffWorkspaceRoot(this.store, session) !== input.workspaceRoot) return false;
      if (session.backendId === input.backendId) return input.generation === session.binding.generation || input.generation === session.binding.generation + 1;
      const pending = this.read(input.sessionId)?.pending, origin = pending?.origin;
      if (pending !== undefined && ["closed", "effect", "ready"].includes(pending.phase) && origin !== undefined
        && pending.profile.backendId === input.backendId && origin.backendId === session.backendId
        && origin.targetRevision === target.revision.toString() && origin.binding.generation === session.binding.generation
        && origin.binding.opaqueRef === session.binding.opaqueRef && origin.binding.nativeSessionId === session.binding.nativeSessionId
        && input.generation === origin.binding.generation + 1) return true;
      const operation = input.operationId === undefined ? undefined : this.store.findOperation(input.operationId);
      const body = operation?.body;
      if (operation?.kind !== "restart_discord_conversation" || operation.status !== "started"
        || operation.connectionId !== undefined || !object(body) || typeof body["conversationId"] !== "string"
        || body["sessionId"] !== session.id || body["targetId"] !== target.descriptor.id
        || body["targetRevision"] !== target.revision.toString() || body["sourceBackendId"] !== session.backendId
        || body["sourceGeneration"] !== session.binding.generation || input.generation !== session.binding.generation + 1
        || body["backendId"] !== input.backendId || body["backendInstanceGeneration"] !== input.backendInstanceGeneration) return false;
      const conversation = this.store.findMessagingConversation(body["conversationId"]);
      if (!conversation || conversation.status !== "active" || conversation.conversationKind !== "direct"
        || conversation.partnerId !== undefined || conversation.sessionId !== session.id
        || conversation.revision.toString() !== body["conversationRevision"]) return false;
      const connection = this.store.getMessagingConnection(conversation.connectionId);
      const route = this.store.resolveMessagingRoute(connection.id);
      return connection.channel === "discord" && connection.enabled && connection.generation === body["channelGeneration"]
        && connection.generation === conversation.channelGeneration && connection.credentialGeneration === body["credentialGeneration"]
        && route.scopeKey === body["routeScopeKey"] && route.revision.toString() === body["routeRevision"] && route.backendId === input.backendId;
    }
    const operation = input.operationId === undefined ? undefined : this.store.findOperation(input.operationId);
    const body = operation?.body;
    const creation = input.operationId === undefined ? undefined : this.creation(input.operationId);
    if (creation && operation?.status === "started" && object(body) && body["targetId"] === input.targetId
      && creation.phase === "effect" && creation.operationBodyHash === operation.bodyHash && creation.targetId === input.targetId
      && creation.targetRevision === target.revision.toString() && creation.backendId === input.backendId
      && creation.backendInstanceGeneration === input.backendInstanceGeneration && creation.workspaceRoot === input.workspaceRoot
      && creation.sessionId === input.sessionId && input.generation === 1) return true;
    return operation?.kind === "create_partner_session" && operation.status === "started" && object(body)
      && body["targetId"] === input.targetId && body["runtimeBackendId"] === input.backendId
      && input.generation === 1 && input.workspaceRoot === target.descriptor.workspaceRoot
      && input.sessionId === `session-${createHash("sha256").update(operation.id).digest("hex").slice(0, 24)}`;
  }
  hasOpenCreation(sessionId: string, workspaceRoot: string): boolean {
    return this.store.listSettings("service", RUNTIME_CREATION_SCOPE).some(setting => {
      const current = this.creation(setting.key);
      return current !== undefined && current.phase !== "closed"
        && (current.sessionId === sessionId || current.workspaceRoot === workspaceRoot);
    });
  }
  creation(operationId: string): RuntimeCreationAdmission | undefined {
    const value = this.store.findSetting("service", RUNTIME_CREATION_SCOPE, operationId)?.value;
    if (value === undefined) return undefined;
    if (!object(value) || !keys(value, ["format", "operationId", "operationBodyHash", "sessionId", "targetId", "targetRevision", "backendId", "backendInstanceGeneration", "workspaceRoot", "phase"])
      || value["format"] !== 1 || !["operationId", "operationBodyHash", "sessionId", "targetId", "targetRevision", "backendId", "workspaceRoot"].every(key => boundedText(value[key], 16_384))
      || !integer(value["backendInstanceGeneration"]) || !["prepared", "effect", "closed", "unknown"].includes(String(value["phase"]))) throw new StoreError("The native runtime creation admission is invalid.");
    return value as unknown as RuntimeCreationAdmission;
  }
  stageCreation(input: Omit<RuntimeCreationAdmission, "format" | "phase">): void {
    const previous = this.creation(input.operationId); if (previous && previous.phase !== "closed" && previous.phase !== "prepared") throw new StoreError("The previous native creation effect must be reconciled before selecting another member.");
    const operation = this.store.getOperation(input.operationId), target = this.store.getTarget(input.targetId);
    if (operation.status !== "started" || operation.bodyHash !== input.operationBodyHash || target.revision.toString() !== input.targetRevision
      || !target.descriptor.trusted || target.descriptor.remoteWorkspace !== undefined) throw new StoreError("The runtime creation admission lost its original Operation or Target.");
    this.store.setSetting("service", RUNTIME_CREATION_SCOPE, input.operationId, { format: 1, ...input, phase: "prepared" });
  }
  creationPhase(operationId: string, phase: RuntimeCreationAdmission["phase"]): void {
    const current = this.creation(operationId); if (!current || current.phase === "unknown" && phase !== "unknown") throw new StoreError("The native creation effect is unknown.");
    this.store.setSetting("service", RUNTIME_CREATION_SCOPE, operationId, { ...current, phase });
  }
  finishCreation(operationId: string): void { this.store.deleteSetting("service", RUNTIME_CREATION_SCOPE, operationId); }
  read(sessionId: string): RuntimeHandoffRecord | undefined {
    const setting = this.store.findSetting("service", SESSION_RUNTIME_HANDOFF_SCOPE, sessionId);
    if (setting === undefined) return undefined;
    const record = readRuntimeHandoffRecord(setting.value);
    if (!record.pending && !record.adopted && !record.injection && record.parked.length === 0) return record;
    const reset = this.store.findSessionResetBoundary(sessionId);
    if (reset === undefined) return record;
    // Older stores left this service setting intact when the task was cleared.
    if (setting.revision <= reset.revision) return { format: 1, generation: record.generation, parked: [] };
    const { pending, adopted, injection, parked, ...base } = record;
    return {
      ...base,
      parked: parked.filter(row => row.binding.generation >= reset.generation),
      ...(adopted === undefined || adopted.binding.generation < reset.generation ? {} : { adopted }),
      ...(pending === undefined || pending.origin !== undefined && pending.origin.binding.generation < reset.generation ? {} : { pending }),
      ...(injection === undefined || injection.binding.generation < reset.generation ? {} : { injection })
    };
  }
  save(sessionId: string, record: RuntimeHandoffRecord): void {
    readRuntimeHandoffRecord(record);
    this.store.setSetting("service", SESSION_RUNTIME_HANDOFF_SCOPE, sessionId, record);
  }
  stage(sessionId: string, generation: number, profile: RuntimeHandoffProfile, source: "agent" | "fallback", options: {
    readonly fresh?: boolean; readonly nativeProvider?: boolean; readonly windowSwitch?: PendingRuntimeHandoff["windowSwitch"];
    readonly worker?: RuntimeWorkerBinding;
    readonly modelSource?: PendingRuntimeHandoff["modelSource"];
    readonly pairedAccountQueueItemId?: string; readonly routeActor?: RuntimeRouteActor; readonly acpContinuation?: PendingRuntimeHandoff["acpContinuation"];
  } = {}): void {
    const { fresh, nativeProvider, windowSwitch, pairedAccountQueueItemId, routeActor, acpContinuation } = options;
    this.store.transaction(() => {
      const current = this.read(sessionId);
      if (generation <= (current?.generation ?? -1)) throw new StoreError("Runtime selection generation did not advance.");
      if (current?.pending && current.pending.phase !== "pending" && current.pending.phase !== "closed") {
        throw new StoreError("The native handoff effect must be reconciled before another selection.");
      }
      this.store.assertRuntimeWorkerBinding(sessionId, options.worker);
      this.save(sessionId, { format: 1, generation, parked: current?.parked ?? [],
        ...(current?.injection === undefined ? {} : { injection: current.injection }),
        pending: { generation, profile, source, phase: current?.pending?.phase === "closed" ? "closed" : "pending",
          ...(routeActor === undefined ? {} : { routeActor }),
          ...(fresh ? { fresh: true } : {}),
          ...(options.worker && { worker: options.worker }),
          ...(options.modelSource && { modelSource: options.modelSource }),
          ...(windowSwitch ? { windowSwitch } : {}),
          ...(nativeProvider ? { nativeProvider: true } : {}),
          ...(pairedAccountQueueItemId === undefined ? {} : { pairedAccountQueueItemId }),
          ...(acpContinuation === undefined ? {} : { acpContinuation }),
          ...(current?.pending?.origin === undefined ? {} : { origin: current.pending.origin }) } });
    });
  }
  transition(sessionId: string, generation: number, pending: PendingRuntimeHandoff): RuntimeHandoffRecord {
    return this.store.transaction(() => {
      const current = this.read(sessionId);
      if (current?.pending?.generation !== generation || pending.generation !== generation) {
        throw new StoreError("Runtime handoff lost its exact durable intent.");
      }
      const owner = current.pending.pairedAccountQueueItemId;
      const continuation = current.pending.acpContinuation;
      const { worker: _worker, modelSource: _modelSource, ...step } = pending;
      const next = { ...current, pending: { ...step,
        ...(current.pending.worker && { worker: current.pending.worker }),
        ...(current.pending.modelSource && { modelSource: current.pending.modelSource }),
        ...(current.pending.windowSwitch === undefined ? {} : { windowSwitch: { ...current.pending.windowSwitch,
          targetWindow: Math.min(current.pending.windowSwitch.targetWindow,
            pending.windowSwitch?.targetWindow ?? current.pending.windowSwitch.targetWindow) } }),
        ...(owner === undefined ? {} : { pairedAccountQueueItemId: owner }),
        ...(continuation === undefined ? {} : { acpContinuation: continuation }),
        ...(current.pending.routeActor === undefined ? {} : { routeActor: current.pending.routeActor }) } };
      this.save(sessionId, next); return next;
    });
  }
  cancel(sessionId: string, generation: number): void {
    this.store.transaction(() => {
      const current = this.read(sessionId); if (!current?.pending) return;
      if (current.pending.phase !== "pending") throw new StoreError("An executing native handoff cannot be discarded.");
      const { pending: _pending, ...remaining } = current;
      this.save(sessionId, { ...remaining, generation });
    });
  }
  settle(sessionId: string, generation: number, binding: NativeSessionBinding): void {
    const current = this.read(sessionId), pending = current?.pending;
    if (!current || pending?.generation !== generation || pending.phase !== "ready" || !pending.origin
      || (!pending.nativeProvider && pending.handoff === undefined)) {
      throw new StoreError("Runtime adoption has no complete prepared receipt.");
    }
    const { pending: _pending, injection: _injection, ...remaining } = current;
    const queueItemId = pending.acpContinuation?.queueItemId ?? pending.pairedAccountQueueItemId;
    const modelWindow = pending.acpContinuation?.kind === "context_overflow" ? pending.acpContinuation.targetWindow : pending.windowSwitch?.targetWindow;
    const { targetId: _target, targetRevision: _revision, workspaceRoot: _root, realWorkspaceRoot: _realRoot, worktreeJson: _worktree,
      permissionMode: _mode, planMode: _plan, promptDigest: _prompt, nativeHistoryEmpty: _empty, modelId: _model, ...parked } = pending.origin;
    this.save(sessionId, { ...remaining, adopted: { profile: pending.profile, binding },
      parked: [...current.parked.filter(row => row.backendId !== parked.backendId && row.backendId !== pending.profile.backendId),
        ...(parked.backendId === pending.profile.backendId ? [] : [parked])],
      ...(!pending.handoff ? {} : { injection: { generation, binding, text: pending.handoff,
        ...(pending.handoffMetrics === undefined ? {} : { metrics: pending.handoffMetrics }),
        ...(pending.switchContext === undefined ? {} : { switchContext: pending.switchContext }),
        ...(modelWindow === undefined ? {} : { modelWindow }),
        ...(queueItemId === undefined ? {} : { queueItemId }) } }) });
  }
  claimInjection(sessionId: string, queueItemId: string): { readonly text: string; readonly switchContext?: RuntimeSwitchContext; readonly modelWindow?: number } | undefined {
    return this.store.transaction(() => {
      const current = this.read(sessionId), injection = current?.injection;
      if (!current || !injection) return undefined;
      const session = this.store.getSession(sessionId).descriptor;
      if (session.binding.opaqueRef !== injection.binding.opaqueRef || session.binding.nativeSessionId !== injection.binding.nativeSessionId) {
        if (injection.queueItemId !== undefined) throw new StoreError("The pending handoff belongs to another native binding.");
        const { injection: _stale, ...remaining } = current;
        this.save(sessionId, remaining);
        return undefined;
      }
      if (injection.queueItemId !== undefined && injection.queueItemId !== queueItemId) {
        throw new StoreError("A prior input owns the unconfirmed handoff injection. Inspect its delivery before continuing.");
      }
      this.save(sessionId, { ...current, injection: { ...injection, queueItemId } });
      return { text: injection.text, ...(injection.switchContext ? { switchContext: injection.switchContext } : {}),
        ...(injection.modelWindow ? { modelWindow: injection.modelWindow } : {}) };
    });
  }
  prepareInjection(sessionId: string, queueItemId: string, attemptId: string, applied: {
    readonly text: string; readonly condensed: boolean; readonly handoffTokens: number;
  }): void {
    this.store.transaction(() => {
      const current = this.read(sessionId);
      if (current?.injection?.queueItemId !== queueItemId) throw new StoreError("The original queue no longer owns this runtime handoff.");
      const { injection } = current;
      const text = applied.text;
      if (!text || !handoffText(text)) throw new StoreError("The consumed runtime handoff text is invalid.");
      const metrics = injection.metrics === undefined ? undefined : {
        ...injection.metrics, handoffCoverage: applied.condensed ? "condensed" as const : injection.metrics.handoffCoverage,
        handoffTokens: applied.handoffTokens,
      };
      const receipt: RuntimeHandoffConsumption = { queueItemId, preview: handoffPreview(redactSecrets(text)), characters: text.length,
        ...(metrics === undefined ? {} : { metrics }) };
      this.save(sessionId, { ...current, injection: { ...injection, prepared: { attemptId, receipt } } });
    });
  }

  consumeInjection(sessionId: string, queueItemId: string, attemptId: string): void {
    this.store.transaction(() => {
      const current = this.read(sessionId);
      if (current?.injection?.queueItemId !== queueItemId || current.injection.prepared?.attemptId !== attemptId) return;
      const { injection, ...remaining } = current;
      this.store.setSetting("service", runtimeHandoffPreviewScope(sessionId), String(injection.binding.generation), injection.prepared!.receipt);
      this.save(sessionId, remaining);
    });
  }

  consumption(sessionId: string, runtimeGeneration: number): RuntimeHandoffConsumption | undefined {
    const setting = this.store.findSetting("service", runtimeHandoffPreviewScope(sessionId), String(runtimeGeneration));
    if (!setting) return undefined;
    const reset = this.store.findSessionResetBoundary(sessionId);
    if (reset && setting.revision <= reset.revision) return undefined;
    if (!validConsumption(setting.value)) throw invalid();
    return setting.value;
  }

  inspect(sessionId: string, eventId: string): RuntimeHandoffInspection | undefined {
    const event = this.store.findEvent(eventId);
    if (event?.sessionId !== sessionId || event.payload.type !== "runtime_handoff") return;
    const session = this.store.getSession(sessionId).descriptor;
    if (session.deletedAt !== undefined || this.store.listEvents({ sessionId, activeNativeTimeline: true,
      afterCursor: event.globalCursor - 1n, limit: 1 })[0]?.id !== eventId) return;
    const receipt = this.consumption(sessionId, event.generation);
    if (receipt) {
      const { queueItemId: _queue, ...inspection } = receipt;
      return { ...inspection, consumed: true };
    }
    const pending = this.read(sessionId)?.injection;
    if (pending?.binding.generation === event.generation) {
      return { preview: handoffPreview(redactSecrets(pending.text)), characters: pending.text.length,
        ...(pending.metrics === undefined ? {} : { metrics: pending.metrics }), consumed: false };
    }
  }

  clearConsumptions(sessionId: string): void {
    const scope = runtimeHandoffPreviewScope(sessionId);
    for (const setting of this.store.listSettings("service", scope)) this.store.deleteSetting("service", scope, setting.key);
  }

  /** A no-progress notice that cannot fit must not turn up beside a later prompt. */
  discardEmptyDelta(sessionId: string, queueItemId: string): void {
    const current = this.read(sessionId);
    if (current?.injection?.queueItemId !== queueItemId || current.injection.switchContext?.hasHistory !== false
      || current.injection.prepared) throw new StoreError("Only the original input may skip an empty switch delta.");
    const { injection: _empty, ...remaining } = current;
    this.save(sessionId, remaining);
  }

  releaseUndispatchedInjection(sessionId: string, queueItemId: string): void {
    const current = this.read(sessionId);
    if (current?.injection?.queueItemId !== queueItemId) return;
    const { queueItemId: _retired, prepared: _prepared, ...injection } = current.injection;
    this.save(sessionId, { ...current, injection });
  }
}

function runtimeHandoffPreviewScope(sessionId: string): string {
  return `${RUNTIME_HANDOFF_PREVIEW_SCOPE}:${sessionId}`;
}

function handoffPreview(text: string): string {
  const excerpt = (limit: number): string => {
    if (text.length <= limit) return text;
    const first = Math.floor((limit - HANDOFF_PREVIEW_MARKER.length) / 2);
    const last = limit - HANDOFF_PREVIEW_MARKER.length - first;
    const head = text.slice(0, first).replace(/[\uD800-\uDBFF]$/u, "");
    const tail = text.slice(-last).replace(/^[\uDC00-\uDFFF]/u, "");
    return head + HANDOFF_PREVIEW_MARKER + tail;
  };
  const preview = excerpt(HANDOFF_PREVIEW_CHARACTERS);
  return Buffer.byteLength(JSON.stringify(preview)) <= HANDOFF_PREVIEW_JSON_BYTES
    ? preview : excerpt(Math.floor((HANDOFF_PREVIEW_JSON_BYTES - 2) / 6));
}

export function readRuntimeHandoffRecord(value: unknown): RuntimeHandoffRecord {
  if (!object(value) || !keys(value, ["format", "generation", "parked", "pending", "adopted", "injection"])
    || value["format"] !== 1 || !integer(value["generation"]) || !Array.isArray(value["parked"])
    || !value["parked"].every(parked) || new Set(value["parked"].map(row => row.backendId)).size !== value["parked"].length) throw invalid();
  const pending = value["pending"];
  const adopted = value["adopted"];
  if (adopted !== undefined && (pending !== undefined || !object(adopted) || !keys(adopted, ["profile", "binding"])
    || !profile(adopted["profile"]) || !binding(adopted["binding"]))) throw invalid();
  if (pending !== undefined && (!object(pending) || !keys(pending, ["generation", "source", "routeActor", "profile", "phase", "worker", "modelSource", "origin", "effect", "backendInstanceGeneration", "binding", "resumed", "handoff", "handoffMetrics", "switchContext", "fresh", "windowSwitch", "nativeProvider", "pairedAccountQueueItemId", "acpContinuation"])
    || pending["modelSource"] !== undefined && (!object(pending["modelSource"]) || !keys(pending["modelSource"], ["controllerDeviceId", "key"])
      || !boundedText(pending["modelSource"]["controllerDeviceId"], 512) || typeof pending["modelSource"]["key"] !== "string"
      || !/^[a-f0-9]{64}$/u.test(pending["modelSource"]["key"]))
    || pending["worker"] !== undefined && (!runtimeWorker(pending["worker"]) || pending["pairedAccountQueueItemId"] !== undefined
      || pending["acpContinuation"] !== undefined)
    || pending["generation"] !== value["generation"] || !["agent", "fallback"].includes(String(pending["source"]))
    || pending["routeActor"] !== undefined && !RUNTIME_ROUTE_ACTORS.some(actor => actor === pending["routeActor"])
    || !profile(pending["profile"]) || !["pending", "closed", "effect", "ready", "unknown"].includes(String(pending["phase"]))
    || pending["origin"] !== undefined && !origin(pending["origin"])
    || pending["phase"] !== "pending" && !origin(pending["origin"])
    || pending["effect"] !== undefined && !["close", "resume", "create", "fork", "configure"].includes(String(pending["effect"]))
    || pending["phase"] === "effect" && pending["effect"] === undefined
    || pending["backendInstanceGeneration"] !== undefined && !integer(pending["backendInstanceGeneration"])
    || pending["binding"] !== undefined && !binding(pending["binding"])
    || pending["resumed"] !== undefined && typeof pending["resumed"] !== "boolean"
    || pending["fresh"] !== undefined && typeof pending["fresh"] !== "boolean"
    || pending["windowSwitch"] !== undefined && (!object(pending["windowSwitch"]) || !keys(pending["windowSwitch"], ["scope", "targetWindow"])
      || pending["windowSwitch"].scope !== "runtime" && pending["windowSwitch"].scope !== "session"
      || !integer(pending["windowSwitch"].targetWindow) || pending["windowSwitch"].targetWindow < 1
      || pending["fresh"] !== true || pending["resumed"] === true || pending["pairedAccountQueueItemId"] !== undefined
      || pending["acpContinuation"] !== undefined || pending["nativeProvider"] !== undefined
      || origin(pending["origin"]) && pending["origin"].backendId !== pending["profile"].backendId)
    || pending["acpContinuation"] !== undefined && (!validAcpContinuation(pending["acpContinuation"], pending["routeActor"])
      || pending["source"] !== "fallback" || pending["fresh"] !== true
      || pending["pairedAccountQueueItemId"] !== undefined || pending["nativeProvider"] !== undefined || pending["resumed"] === true
      || origin(pending["origin"]) && pending["origin"].backendId !== pending["profile"].backendId)
    || pending["pairedAccountQueueItemId"] !== undefined && (!boundedText(pending["pairedAccountQueueItemId"], 512) || pending["source"] !== "fallback"
      || pending["fresh"] !== true || pending["nativeProvider"] !== undefined || origin(pending["origin"]) && pending["origin"].backendId !== pending["profile"].backendId)
    || pending["nativeProvider"] !== undefined && (pending["nativeProvider"] !== true || pending["fresh"] === true
      || origin(pending["origin"]) && pending["origin"].backendId !== pending["profile"].backendId)
    || pending["handoff"] !== undefined && !handoffText(pending["handoff"])
    || pending["switchContext"] !== undefined && (!handoffText(pending["handoff"]) || !validSwitchContext(pending["switchContext"]))
    || handoffText(pending["handoff"]) && origin(pending["origin"]) && pending["origin"].backendId !== pending["profile"].backendId
      && (!validSwitchContext(pending["switchContext"]) || (pending["switchContext"].parkedContextTokens !== undefined) !== pending["resumed"])
    || pending["handoffMetrics"] !== undefined && (!handoffText(pending["handoff"]) || !validMetrics(pending["handoffMetrics"]))
    || pending["phase"] === "ready" && (!binding(pending["binding"]) || !integer(pending["backendInstanceGeneration"])
      || typeof pending["resumed"] !== "boolean" || pending["nativeProvider"] !== true && !handoffText(pending["handoff"])))) throw invalid();
  const injection = value["injection"];
  if (injection !== undefined && (!object(injection) || !keys(injection, ["generation", "binding", "text", "metrics", "switchContext", "modelWindow", "queueItemId", "prepared"])
    || !integer(injection["generation"]) || !binding(injection["binding"]) || !handoffText(injection["text"]) || injection["text"] === ""
    || injection["queueItemId"] !== undefined && !boundedText(injection["queueItemId"], 512)
    || injection["prepared"] !== undefined && (!object(injection["prepared"]) || !keys(injection["prepared"], ["attemptId", "receipt"])
      || !boundedText(injection["prepared"]["attemptId"], 512) || !validConsumption(injection["prepared"]["receipt"])
      || injection["prepared"]["receipt"].queueItemId !== injection["queueItemId"])
    || injection["switchContext"] !== undefined && !validSwitchContext(injection["switchContext"])
    || injection["modelWindow"] !== undefined && (injection["switchContext"] !== undefined
      || !integer(injection["modelWindow"]) || injection["modelWindow"] < 1)
    || injection["metrics"] !== undefined && !validMetrics(injection["metrics"]))) throw invalid();
  return value as unknown as RuntimeHandoffRecord;
}
function invalid() { return new StoreError("Stored native runtime handoff is not a valid current-v1 record."); }
function validAcpContinuation(value: unknown, actor: unknown): boolean {
  if (!object(value) || !boundedText(value["queueItemId"], 512)) return false;
  if (value["kind"] === "without_media") return actor === "user" && keys(value, ["kind", "queueItemId"]);
  return value["kind"] === "context_overflow" && actor === "fallback" && keys(value, ["kind", "queueItemId", "targetWindow"])
    && integer(value["targetWindow"]) && value["targetWindow"] > 0;
}
function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function keys(value: Record<string, unknown>, allowed: readonly string[]) { return Object.keys(value).every(key => allowed.includes(key)); }
function integer(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0; }
function boundedText(value: unknown, cap: number): value is string { return typeof value === "string" && value.length > 0 && value.length <= cap && !value.includes("\0"); }
function handoffText(value: unknown): value is string {
  return value === "" || boundedText(value, MAXIMUM_RUNTIME_HANDOFF_CHARACTERS);
}
function validConsumption(value: unknown): value is RuntimeHandoffConsumption {
  return object(value) && keys(value, ["queueItemId", "preview", "characters", "metrics"]) && boundedText(value["queueItemId"], 512)
    && boundedText(value["preview"], HANDOFF_PREVIEW_CHARACTERS) && Buffer.byteLength(JSON.stringify(value["preview"])) <= HANDOFF_PREVIEW_JSON_BYTES
    && (value["metrics"] === undefined || validMetrics(value["metrics"]))
    && integer(value["characters"]) && value["characters"] > 0 && value["characters"] <= MAXIMUM_RUNTIME_HANDOFF_CHARACTERS;
}

function runtimeWorker(value: unknown): value is RuntimeWorkerBinding {
  return object(value) && keys(value, ["workerId", "goalId", "leadSessionId", "leadGeneration", "leadBackendGeneration", "sessionGeneration", "backendGeneration"])
    && ["workerId", "goalId", "leadSessionId"].every(key => boundedText(value[key], 512))
    && integer(value["leadGeneration"]) && value["leadGeneration"] > 0
    && integer(value["sessionGeneration"]) && value["sessionGeneration"] > 0
    && integer(value["backendGeneration"]) && integer(value["leadBackendGeneration"]);
}
function validSwitchContext(value: unknown): value is RuntimeSwitchContext {
  return object(value) && keys(value, ["hasHistory", "parkedContextTokens"]) && typeof value["hasHistory"] === "boolean"
    && (value["parkedContextTokens"] === undefined || value["parkedContextTokens"] === null
      || integer(value["parkedContextTokens"]) && value["parkedContextTokens"] > 0);
}

function validMetrics(value: unknown): value is RuntimeHandoffMetrics {
  return object(value) && keys(value, ["handoffCoverage", "workLedgerCount", "handoffTokens"])
    && (value["handoffCoverage"] === "complete" || value["handoffCoverage"] === "condensed")
    && integer(value["workLedgerCount"]) && value["workLedgerCount"] <= 0xffff_ffff
    && integer(value["handoffTokens"]) && value["handoffTokens"] <= MAXIMUM_RUNTIME_HANDOFF_CHARACTERS;
}
function binding(value: unknown): value is NativeSessionBinding {
  return object(value) && keys(value, ["opaqueRef", "nativeSessionId", "generation"]) && boundedText(value["opaqueRef"], 8192)
    && integer(value["generation"]) && (value["nativeSessionId"] === undefined || boundedText(value["nativeSessionId"], 8192));
}
function profile(value: unknown): value is RuntimeHandoffProfile {
  return object(value) && keys(value, ["backendId", "providerId", "modelId", "effort", "fastMode"])
    && ["backendId", "providerId", "modelId"].every(key => boundedText(value[key], 512))
    && (typeof value["fastMode"] === "boolean" || value["fastMode"] === "ultrafast") && (value["effort"] === undefined || boundedText(value["effort"], 64));
}
function parked(value: unknown): value is ParkedRuntimeBinding {
  return object(value) && keys(value, ["backendId", "binding", "backendInstanceGeneration", "cursor", "providerId", "contextTokens"])
    && boundedText(value["backendId"], 512) && binding(value["binding"]) && integer(value["backendInstanceGeneration"])
    && (value["providerId"] === undefined || boundedText(value["providerId"], 512))
    && (value["contextTokens"] === undefined || integer(value["contextTokens"]) && value["contextTokens"] > 0)
    && typeof value["cursor"] === "string" && /^(0|[1-9][0-9]*)$/u.test(value["cursor"]);
}
function origin(value: unknown): value is RuntimeHandoffSource {
  if (!object(value) || !keys(value, ["backendId", "binding", "backendInstanceGeneration", "cursor", "providerId", "contextTokens", "targetId", "targetRevision", "workspaceRoot", "realWorkspaceRoot", "worktreeJson", "permissionMode", "planMode", "promptDigest", "nativeHistoryEmpty", "modelId"])) return false;
  const { targetId, targetRevision, workspaceRoot, realWorkspaceRoot, worktreeJson, permissionMode, planMode, promptDigest, nativeHistoryEmpty, modelId, ...base } = value;
  return parked(base) && boundedText(targetId, 512) && typeof targetRevision === "string" && /^[1-9][0-9]*$/u.test(targetRevision)
    && boundedText(workspaceRoot, 8192) && boundedText(realWorkspaceRoot, 8192) && typeof worktreeJson === "string" && worktreeJson.length <= 16384
    && ["ask", "acceptEdits", "auto", "bypassPermissions"].includes(String(permissionMode)) && typeof planMode === "boolean"
    && (modelId === null || boundedText(modelId, 512))
    && (nativeHistoryEmpty === undefined || nativeHistoryEmpty === true)
    && typeof promptDigest === "string" && /^[a-f0-9]{64}$/u.test(promptDigest);
}
