import { SessionRuntimeHandoffStore, operationBodyHash, type OperationalStore, type StoredSession } from "@joko/store";
import type { OperationMutation } from "@joko/contracts";
import { readWorkerWorkspaceBinding, workerWorkspaceTarget } from "./collaboration-worker-workspace.js";
import type { HostedAgentSettings } from "./hosted-agent-settings.js";
import { incomingScope, readIndexedWorker } from "./paired-worker-binding.js";
import type { IncomingPairedWorker } from "./paired-worker-execution.js";
import type { ProviderGroupDirectorySource } from "./provider-group-directory.js";
import type { SessionRuntimeProfile } from "./session-runtime-control.js";
import { materializedNativeStateObservation, nativeStateObservationIsCurrent, SESSION_NATIVE_STATE_OBSERVATION_SETTING_KEY } from "./native-state-observation.js";

export interface PairedWorkerRuntimeRoute extends SessionRuntimeProfile {
  readonly sourceKey: string;
  readonly nativeBackendGeneration: number;
  readonly providerGeneration?: number;
}

interface WorkerHandoff {
  readonly workerId: string;
  readonly operationId: string;
  readonly generation: number;
  readonly source: StoredSession["descriptor"]["binding"];
  readonly workspaceIdentity: string;
  readonly route: PairedWorkerRuntimeRoute;
}

const pendingKey = "paired-worker-runtime-intent-v1";

/** The execution node's paired owner selects an Agent; the Worker's product Session and original Lead stay here. */
export class PairedWorkerRuntimeHandoffs {
  readonly #recoverable = new Map<string, { readonly workerId: string; readonly projectGeneration: number; readonly runtimeGeneration: number;
    readonly sessionGeneration: number; readonly modelComputerGeneration?: number }>();

  constructor(readonly settings: HostedAgentSettings, readonly sources: () => readonly ProviderGroupDirectorySource[],
    readonly assertWorker: (binding: IncomingPairedWorker) => void) {}

  rememberStartup(worker: IncomingPairedWorker): void {
    if (worker.state !== "ready" || !worker.sessionId || worker.relocatedRuntime) return;
    const store = this.settings.store, session = store.findSession(worker.sessionId)?.descriptor, project = worker.open.project;
    const computer = worker.modelComputer;
    if (!session || session.archived || session.deletedAt !== undefined || session.backendId !== (computer?.backendId ?? project.backendId) || session.targetId !== project.targetId) return;
    const backends = store.listBackends(), backend = backends.find(row => row.descriptor.id === project.backendId)?.descriptor;
    if (!backend || backend.health === "unavailable" || backend.instanceGeneration === project.backendGeneration || !session.binding.opaqueRef) return;
    const runtime = backends.find(row => row.descriptor.id === session.backendId)?.descriptor;
    if (!runtime) return;
    const source = computer && this.groupSource(computer);
    if (computer && !source) return;
    const modelComputerGeneration = computer?.nativeBackendGeneration ?? (source?.kind === "device" ? source.nativeBackendInstanceGeneration : undefined);
    if (source?.kind === "device" && (modelComputerGeneration === undefined || source.nativeBackendInstanceGeneration !== modelComputerGeneration)) return;
    if (worker.nativeBinding) {
      if (worker.nativeBinding.opaqueRef !== session.binding.opaqueRef || worker.nativeBinding.nativeSessionId !== session.binding.nativeSessionId) return;
    } else {
      if (worker.sessionGeneration !== session.binding.generation) return;
      const { opaqueRef, nativeSessionId } = session.binding;
      store.setSetting("service", incomingScope, worker.open.workerId, { ...worker, nativeBinding: {
        opaqueRef, ...(nativeSessionId !== undefined && { nativeSessionId })
      } } satisfies IncomingPairedWorker);
    }
    this.#recoverable.set(session.id, { workerId: worker.open.workerId, projectGeneration: backend.instanceGeneration, runtimeGeneration: runtime.instanceGeneration,
      sessionGeneration: session.binding.generation, ...(modelComputerGeneration !== undefined && { modelComputerGeneration }) });
  }

  coldAttachment(session: StoredSession): boolean {
    if (!this.#recoverable.has(session.descriptor.id)) return false;
    const worker = readIndexedWorker(this.settings.store, session.descriptor.id);
    return worker !== undefined && this.admitsColdWorker(worker, true);
  }

  admitsColdWorker(worker: IncomingPairedWorker, admission: boolean): boolean {
    if (!worker.sessionId || worker.state !== "ready" || worker.relocatedRuntime) return false;
    const original = this.#recoverable.get(worker.sessionId);
    if (!original || original.workerId !== worker.open.workerId) return false;
    const store = this.settings.store, session = store.getSession(worker.sessionId).descriptor, project = worker.open.project;
    const selected = worker.modelComputer ?? project;
    if (store.getBackend(project.backendId).descriptor.instanceGeneration !== original.projectGeneration
      || store.getBackend(selected.backendId).descriptor.instanceGeneration !== original.runtimeGeneration
      || session.backendId !== selected.backendId || session.targetId !== project.targetId || !worker.nativeBinding
      || session.binding.opaqueRef !== worker.nativeBinding.opaqueRef || session.binding.nativeSessionId !== worker.nativeBinding.nativeSessionId) return false;
    if (worker.modelComputer) {
      const source = this.groupSource(worker.modelComputer);
      if (!source || !source.remotelyEnabled || !source.models.some(row => row.modelId === selected.modelId)
        || source.kind === "device" && (original.modelComputerGeneration === undefined || source.nativeBackendInstanceGeneration !== original.modelComputerGeneration)) return false;
      if (!admission) source.assertCurrent();
    }
    const target = workerWorkspaceTarget(store, session, store.getTarget(session.targetId).descriptor);
    if (worker.openedProfile && target.workspaceRoot !== worker.openedProfile.workingDirectory) return false;
    if (admission) return true;
    // A previous process's observation cannot confirm a native dispatch in this one.
    const observed = materializedNativeStateObservation(store.findSetting("session", session.id, SESSION_NATIVE_STATE_OBSERVATION_SETTING_KEY)?.value);
    return session.binding.generation > original.sessionGeneration && observed !== undefined
      && nativeStateObservationIsCurrent(observed, session.binding.generation, session.binding.opaqueRef)
      && observed.state.nativeSessionId === session.binding.nativeSessionId && observed.state.modelId === selected.modelId
      && observed.state.providerId === selected.providerId && observed.state.permissionMode === (project.permissionMode ?? "ask")
      && observed.state.fastMode === (project.fastMode ?? false) && (project.effort === undefined || observed.state.effort === project.effort);
  }

  groupSource(computer: { readonly memberKey: string; readonly backendId: string; readonly providerId: string }): ProviderGroupDirectorySource | undefined {
    return this.sources().find(source => source.key === computer.memberKey && source.backendId === computer.backendId
      && source.providerId === computer.providerId && source.kind !== "share");
  }

  waitsForModelComputer(sessionId: string, queueItemId: string): boolean {
    const store = this.settings.store, worker = readIndexedWorker(store, sessionId);
    if (!worker || worker.state !== "ready" || !store.findSetting("service", sessionId, "paired-worker-input:" + queueItemId)) return false;
    const active = worker.relocatedRuntime, computer = active ? { ...active, memberKey: active.sourceKey } : worker.modelComputer;
    if (!computer) return false;
    const source = this.groupSource(computer);
    if (source?.kind !== "device" || !source.remotelyEnabled) return false;
    if (!source.available) return true;
    try { source.assertCurrent(); return false; } catch { return true; }
  }

  currentRoute(profile: SessionRuntimeProfile): PairedWorkerRuntimeRoute {
    const sources = this.sources().filter(source => source.backendId === profile.backendId && source.providerId === profile.providerId
      && source.kind !== "share" && source.available && source.remotelyEnabled && source.models.some(model => model.modelId === profile.modelId));
    const source = sources.length === 1 ? sources[0] : undefined;
    if (source?.nativeBackendInstanceGeneration === undefined) throw new Error("The executing Worker requires a currently authorized native model computer.");
    source.assertCurrent();
    const provider = this.settings.snapshot().value.providers.find(row => row.backendId === profile.backendId && row.providerId === profile.providerId);
    if (source.kind === "local" && (!provider?.enabled || !this.settings.allowsModel(profile.backendId, profile.providerId, profile.modelId))) {
      throw new Error("The execution computer has not enabled this Worker model.");
    }
    return { backendId: profile.backendId, providerId: profile.providerId, modelId: profile.modelId, fastMode: profile.fastMode,
      ...(profile.effort !== undefined && { effort: profile.effort }), sourceKey: source.key,
      nativeBackendGeneration: source.nativeBackendInstanceGeneration, ...(source.kind === "local" && provider && { providerGeneration: provider.generation }) };
  }

  stage(session: StoredSession, generation: number, profile: SessionRuntimeProfile, operationId?: string): void {
    const store = this.settings.store, id = session.descriptor.id, worker = readIndexedWorker(store, id);
    if (!worker || worker.state === "released" || worker.state === "archived") return;
    if (profile.backendId === session.descriptor.backendId) return;
    if (worker.state !== "ready" || worker.sessionId !== id || !operationId) throw new Error("The executing Worker requires its owner's explicit runtime selection.");
    this.assertWorker(worker);
    this.#assertOwnerSelection(id, operationId, generation - 1, true);
    store.setSetting("service", id, pendingKey, { workerId: worker.open.workerId, operationId, generation, source: session.descriptor.binding,
      workspaceIdentity: this.#workspaceIdentity(session), route: this.currentRoute(profile) } satisfies WorkerHandoff);
  }

  /** The execution service may restart before opening the new native Agent. Its
   * local proxy incarnation is temporary; the chosen native computer is pinned. */
  ownsPending(worker: IncomingPairedWorker): boolean {
    if (!worker.sessionId) return false;
    const store = this.settings.store;
    const pending = new SessionRuntimeHandoffStore(store).read(worker.sessionId)?.pending;
    if (!pending) return false;
    return this.#selection(store.getSession(worker.sessionId), worker, pending.generation, pending.profile) !== undefined;
  }

  pending(source: StoredSession, generation: number, profile: SessionRuntimeProfile): WorkerHandoff | undefined {
    const worker = readIndexedWorker(this.settings.store, source.descriptor.id);
    const intent = this.#selection(source, worker, generation, profile);
    if (intent && worker) this.assertWorker(worker);
    return intent;
  }

  #selection(source: StoredSession, worker: IncomingPairedWorker | undefined, generation: number, profile: SessionRuntimeProfile): WorkerHandoff | undefined {
    const store = this.settings.store, id = source.descriptor.id;
    const intent = store.findSetting<WorkerHandoff>("service", id, pendingKey)?.value;
    if (!intent && (!worker || worker.state === "released" || worker.state === "archived" || profile.backendId === source.descriptor.backendId)) return;
    if (!intent || worker?.state !== "ready" || worker.sessionId !== id || worker.open.workerId !== intent.workerId || intent.generation !== generation
      || intent.source.opaqueRef !== source.descriptor.binding.opaqueRef || intent.source.nativeSessionId !== source.descriptor.binding.nativeSessionId
      || intent.workspaceIdentity !== this.#workspaceIdentity(source)) {
      throw new Error("The original Worker runtime handoff is no longer current.");
    }
    this.#assertOwnerSelection(id, intent.operationId, generation - 1, false);
    if (operationBodyHash(this.currentRoute(profile)) !== operationBodyHash(intent.route)) throw new Error("The executing Worker's runtime selection changed.");
    return intent;
  }

  adopt(store: OperationalStore, workerIntent: WorkerHandoff | undefined, adopted: StoredSession): void {
    if (!workerIntent) return;
    const id = adopted.descriptor.id, owner = readIndexedWorker(store, id);
    const current = store.getSetting<WorkerHandoff>("service", id, pendingKey);
    const { route } = workerIntent, session = adopted.descriptor;
    if (owner?.state !== "ready" || owner.open.workerId !== workerIntent.workerId || operationBodyHash(current.value) !== operationBodyHash(workerIntent)
      || session.targetId !== owner.open.project.targetId || session.backendId !== route.backendId || session.modelId !== route.modelId
      || session.providerId !== route.providerId || session.fastMode !== route.fastMode || session.effort !== route.effort) {
      throw new Error("The adopted Worker runtime does not match the authorized selection.");
    }
    store.setSetting("service", incomingScope, owner.open.workerId, { ...owner, relocatedRuntime: { ...route, binding: session.binding } } satisfies IncomingPairedWorker);
    store.deleteSetting("service", id, pendingKey);
  }

  cancel(sessionId: string, generation: number, operationId?: string): void {
    if (!this.hasIntent(sessionId)) return;
    this.#assertOwnerSelection(sessionId, operationId, generation, true);
    this.discard(sessionId);
  }

  hasIntent(sessionId: string): boolean {
    return this.settings.store.findSetting("service", sessionId, pendingKey) !== undefined;
  }

  discard(sessionId: string): void {
    if (this.hasIntent(sessionId)) this.settings.store.deleteSetting("service", sessionId, pendingKey);
  }

  #assertOwnerSelection(sessionId: string, operationId: string | undefined, expectedGeneration: number, starting: boolean): void {
    const store = this.settings.store, operation = operationId === undefined ? undefined : store.findOperation(operationId);
    const connection = operation?.connectionId === undefined ? undefined : store.getConnection(operation.connectionId);
    const payload = (operation?.body as Partial<OperationMutation> | undefined)?.payload;
    if (!operation || operation.kind !== "setSessionRuntime" || (starting ? operation.status !== "started" : operation.status === "failed")
      || connection?.state !== "active"
      || !payload || payload.case !== "setSessionRuntime" || payload.value.sessionId !== sessionId
      || String(payload.value.expectedRuntimeGeneration) !== String(expectedGeneration)) {
      throw new Error("The original Worker runtime selection is unavailable.");
    }
    store.authorizeConnection(connection.id, connection.authKeyDigest);
  }

  #workspaceIdentity(session: StoredSession): string {
    const store = this.settings.store, target = store.getTarget(session.descriptor.targetId);
    const selected = workerWorkspaceTarget(store, session.descriptor, target.descriptor);
    const directory = readWorkerWorkspaceBinding(store, session.descriptor.id);
    return operationBodyHash({ target: target.descriptor.id, revision: target.revision.toString(), root: selected.workspaceRoot,
      ...(directory && { directory }) });
  }
}
