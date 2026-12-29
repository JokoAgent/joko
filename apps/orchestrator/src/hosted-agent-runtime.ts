import { createHash } from "node:crypto";
import type { BackendAdapter, BackendDescriptor, BlobRef, CapabilityManifest, ProviderModel, HostedExecution, NativeTextInferenceInput, BackgroundWorkflowReadInput, BackgroundTaskOutputResult } from "@joko/core";
import type { HostedEngineAccountCommand, HostedEngineAccountState, HostedNativeInferenceRequest } from "@joko/adapter-hosted";
import { create } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import { HostedAgentStore, ProviderGroupUsageStore, type HostedNativeProviderGrantOwner, type OperationalStore } from "@joko/store";
import { Code, ConnectError, type HandlerContext } from "@connectrpc/connect";
import type { ConnectionManager } from "./connection-manager.js";
import { HostedAgentHost, HostedAgentHostError, type HostedAgentHostOptions, type HostedAgentPrincipal, type HostedAgentOpen } from "./hosted-agent-host.js";
import { HostedAgentSessionSlots } from "./hosted-agent-limits.js";
import { ProviderOwnerTokenLimits } from "./provider-owner-token-limit.js";
import { subscriptionFastAllowed, subscriptionSpeedCatalog } from "./provider-fast-policy.js";
import { HostedAgentSettings } from "./hosted-agent-settings.js";
import { HostedGuestRetention } from "./hosted-agent-guest-retention.js";
import type { HostedAgentConnectOptions, HostedAgentLifecycleEndpointPort } from "./hosted-agent-connect-service.js";
import { toProtoCapability, toProtoModelDescriptor } from "./proto-mapper.js";
import { HOSTED_AGENT_WIRE_FORMAT } from "./hosted-agent-wire.js";
import { purgeHostedAgentStorage } from "./hosted-agent-run.js";
import type { HostedAgentNativeMcp } from "./hosted-agent-native-mcp.js";
import { HostedAgentDerivations } from "./hosted-agent-derivations.js";
import { HostedAgentWorkflowProgress } from "./hosted-agent-workflow-progress.js";
import type { ProviderGroupRuntime } from "./provider-group-runtime.js";
import { providerGroupDefaultMember } from "./provider-group-directory.js";
import { belowQuotaReserve } from "./provider-group-quota.js";

function modelFilter(modelIds: readonly string[] | undefined): (modelId: string) => boolean {
  const selected = modelIds && new Set(modelIds);
  return modelId => selected === undefined || selected.has(modelId);
}

export interface HostedAgentBackendFactory {
  readonly backendId: string;
  readonly displayName?: string;
  readonly providerIds: () => readonly string[];
  readonly subscriptionProviderIds?: () => readonly string[];
  readonly providerDisplayName?: (providerId: string) => string;
  readonly capabilities?: () => CapabilityManifest;
  readonly version?: () => string;
  readonly isolatedGuests?: () => boolean;
  /** Includes owner-selected group members and explicitly isolated direct shares. */
  readonly ordinaryTasksOnly?: true;
  readonly hostToolsOnly?: () => boolean;
  readonly describe?: () => Pick<BackendDescriptor, "adapterKind" | "providers">;
  /** Current enabled, authenticated models on the actual native Provider node. */
  readonly models: () => readonly ProviderModel[];
  readonly create: (input: HostedAgentBackendCreation) => BackendAdapter | Promise<BackendAdapter>;
  readonly readWorkflowProgress?: (home: string, input: BackgroundWorkflowReadInput) => Promise<BackgroundTaskOutputResult>;
  readonly readEngineAccount?: (sessionId: string, route: string, model: string, signal: AbortSignal) => Promise<HostedEngineAccountState | null>;
}
export interface HostedAgentBackendCreation {
  readonly home: string; readonly trust: "owner" | "guest"; readonly providerId: string;
  readonly hostToolsOnly?: true;
  readonly sourceMcp?: HostedAgentNativeMcp;
  readonly providerIds: readonly string[]; readonly modelIds: readonly string[]; readonly signal: AbortSignal; readonly execution: HostedExecution;
  readonly nativeOwner: { readonly sessionId: string; readonly targetId: string; readonly generation: number; readonly backendInstanceGeneration: number };
  readonly readBlob: (blob: BlobRef) => Promise<Uint8Array>;
  readonly assertModelAllowed: (providerId: string, modelId: string) => void;
}
export interface HostedAgentRuntimeOptions {
  readonly providerGroups?: () => Pick<ProviderGroupRuntime, "directory" | "store" | "taskModels"> | undefined;
  readonly captureSubscriptionFingerprint?: import("./paired-subscription-catalog.js").CaptureSubscriptionFingerprint;
  readonly publicProviderFamily?: (backendId: string, providerId: string) => string | undefined;
  readonly inferNativeText?: (backendId: string, input: NativeTextInferenceInput) => Promise<string>;
  readonly store: OperationalStore;
  readonly root: string;
  readonly nodeId?: string;
  readonly artifactCapacityBytes: number;
  readonly connections: ConnectionManager;
  readonly factories: readonly HostedAgentBackendFactory[];
  readonly authenticateGuest?: (context: HandlerContext) => HostedAgentPrincipal | Promise<HostedAgentPrincipal>;
  readonly decorateCatalog?: (value: contract.GetHostedAgentCatalogResponse) => contract.GetHostedAgentCatalogResponse;
  readonly resolveSharedProvider?: (backendId: string, providerId: string) => { readonly catalog: contract.HostedAgentBackendCatalog;
    readonly models: readonly ProviderModel[]; readonly assertCurrent: () => void } | undefined;
}

/** Composes native process ownership, the durable native journal and current
 * remote permissions. Factory credentials and networking stay on this node. */
export class HostedAgentRuntime {
  readonly settings: HostedAgentSettings;
  readonly ownerLimits: ProviderOwnerTokenLimits;
  readonly slots: HostedAgentSessionSlots;
  readonly host: HostedAgentHost;
  readonly #factories: Map<string, HostedAgentBackendFactory>;
  readonly #options: HostedAgentRuntimeOptions;
  readonly #derivations: HostedAgentDerivations;
  readonly #retention: HostedGuestRetention;
  #endpoint?: HostedAgentLifecycleEndpointPort;
  #extensionSync?: {
    invoke(peerScope: string, bytes: Uint8Array, signal: AbortSignal, assertCurrent: () => void): Promise<Uint8Array>;
    retire(peerScopePrefix: string): void;
  };
  get extensionSync() { return this.#extensionSync; }
  installExtensionSync(handler: NonNullable<HostedAgentRuntime["extensionSync"]>): void {
    if (this.#extensionSync && this.#extensionSync !== handler) throw new Error("The plugin sync owner is already installed."); this.#extensionSync = handler;
  }
  get endpoint(): HostedAgentLifecycleEndpointPort { return this.#endpoint ?? this.host; }
  registerTaskEngine(factory: HostedAgentBackendFactory): () => void {
    if (factory.ordinaryTasksOnly !== true || this.#factories.has(factory.backendId)) throw new Error("The hosted task engine already has an owner.");
    this.#factories.set(factory.backendId, factory);
    return () => {
      if (this.#factories.get(factory.backendId) !== factory) return;
      this.#factories.delete(factory.backendId);
      void this.endpoint.sweep().catch(() => {});
    };
  }
  installEndpoint(endpoint: HostedAgentLifecycleEndpointPort): void {
    if (this.#endpoint && this.#endpoint !== endpoint) throw new Error("The native endpoint owner is already installed."); this.#endpoint = endpoint;
  }
  constructor(options: HostedAgentRuntimeOptions) {
    this.ownerLimits = new ProviderOwnerTokenLimits(options.store, options.nodeId ?? "node");
    this.#options = options; this.settings = new HostedAgentSettings(options.store); this.slots = new HostedAgentSessionSlots(() => this.settings.limits());
    this.#factories = new Map(options.factories.map(factory => [factory.backendId, factory]));
    if (this.#factories.size !== options.factories.length) throw new Error("Hosted Agent Backend factories conflict.");
    const derivations = this.#derivations = new HostedAgentDerivations({ root: options.root, store: new HostedAgentStore(options.store), slots: this.slots,
      artifactCapacityBytes: options.artifactCapacityBytes, isRunning: (source, operation) => this.host.hasNativeDerivation(source, operation),
      assertAdoption: (principal, record) => {
        const route = record.derivation!;
        this.assertGuestSelection(principal, { backendId: record.owner.backendId, providerId: route.providerId, modelId: route.modelId });
      },
      createAdapter: (record, creation, assertCurrent) => {
        const route = record.derivation!, factory = this.#factories.get(record.owner.backendId);
        if (!factory || record.owner.trust === "guest" && factory.isolatedGuests?.() !== true) throw new HostedAgentHostError("UNAVAILABLE");
        const assertModelAllowed = (providerId: string, modelId: string) => {
          assertCurrent(); if (providerId !== route.providerId || modelId !== route.modelId) throw new HostedAgentHostError("ACCESS_DENIED");
        };
        return factory.create({ ...creation, trust: record.owner.trust, providerId: route.providerId, providerIds: [route.providerId], modelIds: [route.modelId], assertModelAllowed,
          readBlob: async () => { throw new Error("Native cleanup has no input Blob authority."); } });
      } });
    const workflow = new HostedAgentWorkflowProgress({ root: options.root, store: new HostedAgentStore(options.store),
      authorize: (principal, command) => {
        const factory = this.#factories.get(command.backendId);
        if (!factory?.readWorkflowProgress || principal.trust === "guest" && factory.isolatedGuests?.() !== true) throw new HostedAgentHostError("UNAVAILABLE");
        const access = this.captureWorkflowReadAccess(principal, command);
        const assertCurrent = (): void => {
          access(); if (this.#factories.get(command.backendId) !== factory) throw new HostedAgentHostError("UNAVAILABLE");
        };
        assertCurrent(); return { read: factory.readWorkflowProgress.bind(factory), assertCurrent };
      } });
    this.host = new HostedAgentHost({ store: options.store, authorize: this.#authorize, infer: this.#infer, authorizeInference: this.#inferenceAccess,
      providerIdleMinutes: () => this.settings.providerIdleMinutes(),
      readWorkflowProgress: (principal, command, signal) => workflow.read(principal, command, signal),
      readEngineAccount: (principal, command, signal) => this.#readEngineAccount(principal, command, signal),
      manageDerivation: (principal, command) => derivations.manage(principal, command, AbortSignal.timeout(25_000)) });
    const sessions = new HostedAgentStore(options.store);
    this.#retention = new HostedGuestRetention({ root: options.root, sessions, settings: this.settings,
      safeToRetire: record => this.#canPurgeNativeRecord(sessions, record) });
  }
  #inheritedReserve(backendId: string, providerId: string): number | undefined {
    const factory = this.#factories.get(backendId);
    if (!factory) return undefined;
    const groups = this.#options.providerGroups?.();
    const source = groups?.directory.sources().find(item => item.kind === "local" && item.backendId === backendId && item.providerId === providerId);
    if (!factory.ordinaryTasksOnly && !factory.subscriptionProviderIds?.().includes(providerId)
      && source?.accessKind !== "subscription"
      && !factory.describe?.().providers?.some(item => item.providerId === providerId && item.accessKind === "subscription")
      && !groups?.store.snapshot({ backendId, providerId }).config?.members.some(member => groups.directory.sourceForMember(member)?.accessKind === "subscription")) return undefined;
    const family = source?.brand ?? this.#options.publicProviderFamily?.(backendId, providerId);
    const percent = family && groups?.taskModels.config.autoReservePercent[family];
    return typeof percent === "number" && Number.isInteger(percent) && percent > 0 && percent <= 99 ? percent : 0;
  }
  effectiveReserve(principal: HostedAgentPrincipal, route: { backendId: string; providerId: string }, controller?: number): number | undefined {
    if (principal.localApplication) return undefined;
    const inherited = this.#inheritedReserve(route.backendId, route.providerId);
    if (inherited === undefined) return undefined;
    const host = this.settings.reservePercent(route.backendId, route.providerId) ?? inherited;
    const own = principal.trust === "owner" && controller !== undefined && Number.isInteger(controller) && controller >= 1 && controller <= 99
      ? controller : 0;
    return Math.max(host, own) || undefined;
  }
  async #readReserve(principal: HostedAgentPrincipal, route: { backendId: string; providerId: string; modelId: string },
    controller: number | undefined, signal: AbortSignal): Promise<() => void> {
    const percent = this.effectiveReserve(principal, route, controller);
    const assertCurrent = () => {
      principal.assertCurrent(); signal.throwIfAborted();
      if (this.effectiveReserve(principal, route, controller) !== percent) throw new HostedAgentHostError("UNAVAILABLE");
    };
    const groups = this.#options.providerGroups?.();
    if (!percent || !groups) return assertCurrent;
    const source = groups.directory.sources().find(item => item.kind === "local" && item.backendId === route.backendId && item.providerId === route.providerId);
    if (!source) throw new HostedAgentHostError("UNAVAILABLE");
    // Engine leases probe their bound account immediately before dispatch.
    // An aggregate from a sibling account cannot authorize the native prompt.
    if (this.#factories.get(route.backendId)?.ordinaryTasksOnly) return assertCurrent;
    const member = providerGroupDefaultMember(source);
    const quota = await groups.directory.options.quotas.read(member, route.modelId, signal);
    assertCurrent(); source.assertCurrent();
    if (belowQuotaReserve(quota, percent)) throw new HostedAgentHostError("UNAVAILABLE");
    return () => { assertCurrent(); source.assertCurrent(); };
  }
  connectOptions(): HostedAgentConnectOptions {
    const runtime = this;
    return { get host() { return runtime.endpoint; }, authenticate: context => this.authenticate(context),
      captureSubscriptionFingerprint: this.#options.captureSubscriptionFingerprint, catalog: principal => {
      principal.assertCurrent();
      // A future shared catalog must be derived from its original issuer's
      // grant. An owner catalog must never be borrowed by a task-sharing guest.
      if (principal.trust === "guest") {
        const grant = principal.providerGrant; if (!grant) throw new HostedAgentHostError("ACCESS_DENIED"); grant.assertCurrent();
        const provider = this.shareableProvider(grant.backendId, grant.providerId);
        return create(contract.GetHostedAgentCatalogResponseSchema, { format: HOSTED_AGENT_WIRE_FORMAT, remoteControlEnabled: true,
          backends: [{ ...provider.catalog, providers: provider.catalog.providers.map(item => ({ ...item, subscriptionFingerprint: "", publicProviderFamily: "",
            models: item.models.filter(model => grant.modelIds.includes(model.key?.modelId ?? "")) })) }] });
      }
      const snapshot = this.settings.snapshot();
      const catalog = create(contract.GetHostedAgentCatalogResponseSchema, { format: HOSTED_AGENT_WIRE_FORMAT,
        remoteControlEnabled: snapshot.value.remoteControlEnabled,
        backends: [...this.#factories.values()].map(factory => {
          const models = this.#speedCatalog(factory.backendId, factory.models());
          const subscriptions = new Set(factory.subscriptionProviderIds?.());
          return { backendId: factory.backendId, instanceGeneration: BigInt(this.#options.store.getBackend(factory.backendId).descriptor.instanceGeneration), displayName: factory.displayName ?? factory.backendId, nativeAdapterKind: factory.describe?.().adapterKind ?? "", nodeId: this.#options.nodeId ?? "", maxRuns: this.settings.limits().perDevice,
            capabilities: [...(factory.capabilities?.().values() ?? [])].map(toProtoCapability), version: factory.version?.() ?? "",
            providers: factory.providerIds().map(providerId => {
              const current = models.filter(model => model.providerId === providerId);
              const descriptor = factory.describe?.().providers?.find(provider => provider.providerId === providerId);
              return { providerId, displayName: factory.providerDisplayName?.(providerId) ?? providerId,
                accessKind: subscriptions.has(providerId) ? "subscription" : descriptor?.accessKind ?? "", accessProduct: descriptor?.accessProduct ?? "",
                remoteInvocationEnabled: this.settings.providerEnabled(factory.backendId, providerId), connected: current.length > 0,
                models: current.map(model => toProtoModelDescriptor(factory.backendId, model)) };
            }) };
        }) });
      const decorated = this.#options.decorateCatalog?.(catalog) ?? catalog;
      return create(contract.GetHostedAgentCatalogResponseSchema, { ...decorated, backends: decorated.backends.map(backend => ({ ...backend,
        providers: backend.providers.map(provider => {
          const modelIds = this.settings.modelIds(backend.backendId, provider.providerId), allowed = modelFilter(modelIds);
          return { ...provider, subscriptionFingerprint: "",
            inheritedReservePercent: principal.pairedControllerNodeId ? undefined : this.#inheritedReserve(backend.backendId, provider.providerId),
            publicProviderFamily: principal.pairedControllerNodeId && !provider.group
            ? this.#options.publicProviderFamily?.(backend.backendId, provider.providerId) ?? "" : "",
            manageableModels: provider.models, modelAccess: contract.toRemoteModelAccess(modelIds),
            models: provider.models.filter(model => allowed(model.key?.modelId ?? "")) };
        }) })) });
    },
      management: { settings: this.settings, slots: this.slots, supportsReserve: (backendId, providerId) => this.#inheritedReserve(backendId, providerId) !== undefined,
        assertProviderExists: (backendId, providerId) => {
        if (!this.#factories.get(backendId)?.providerIds().includes(providerId)) throw new HostedAgentHostError("UNAVAILABLE");
      }, onChanged: kind => {
        if (kind === "guest_home_retention") void this.#retention.trigger();
        return this.endpoint.sweep();
      } } };
  }
  localApplicationOptions(authenticate: HostedAgentConnectOptions["authenticate"]): HostedAgentConnectOptions {
    return {
      host: this.endpoint,
      authenticate,
      catalog: principal => {
        principal.assertCurrent();
        if (!principal.localApplication || principal.trust !== "guest") throw new HostedAgentHostError("ACCESS_DENIED");
        const backends = [...this.#factories.values()].flatMap(factory => {
          if ((factory.ordinaryTasksOnly && factory.hostToolsOnly?.() !== true) || factory.isolatedGuests?.() !== true) return [];
          const models = this.#speedCatalog(factory.backendId, factory.models());
          const providers = factory.providerIds().flatMap(providerId => {
            const matching = models.filter(model => model.providerId === providerId);
            if (!matching.length) return [];
            return [{
              providerId, displayName: factory.providerDisplayName?.(providerId) ?? providerId,
              connected: true, models: matching.map(model => toProtoModelDescriptor(factory.backendId, model))
            }];
          });
          if (!providers.length) return [];
          const descriptor = this.#options.store.getBackend(factory.backendId).descriptor;
          return [{
            backendId: factory.backendId, displayName: factory.displayName ?? factory.backendId, providers,
            nativeAdapterKind: descriptor.adapterKind, instanceGeneration: BigInt(descriptor.instanceGeneration),
            maxRuns: this.settings.limits().perDevice
          }];
        });
        return create(contract.GetHostedAgentCatalogResponseSchema, { format: HOSTED_AGENT_WIRE_FORMAT, backends });
      }
    };
  }
  async retireLocalApplication(principal: HostedAgentPrincipal): Promise<void> {
    if (principal.localApplication !== true || principal.trust !== "guest") throw new HostedAgentHostError("ACCESS_DENIED");
    await this.endpoint.closePrincipal(principal);
    const store = new HostedAgentStore(this.#options.store);
    for (const record of store.list()) {
      if ((record.owner.authorityId !== principal.id && !record.owner.authorityId.startsWith(`${principal.id}:member:`))
        || record.owner.deviceId !== principal.deviceId || record.owner.trust !== "guest") continue;
      if (!this.#canPurgeNativeRecord(store, record)) throw new HostedAgentHostError("UNAVAILABLE");
      await purgeHostedAgentStorage({ root: this.#options.root, store, key: record.key, leaseId: record.leaseId });
    }
  }
  async close(): Promise<void> {
    // The facade owns onward native cleanups; base retains the actual local
    // processes. An uncertain onward close must not skip local cleanup.
    const errors: unknown[] = [];
    await this.#retention.close();
    if (this.#endpoint && this.#endpoint !== this.host) { try { await this.#endpoint.dispose(); } catch (error) { errors.push(error); } }
    try { await this.host.dispose(); } catch (error) { errors.push(error); }
    try { await this.#derivations.dispose(); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, "Native endpoint cleanup could not be confirmed.");
  }
  /** Reconcile private data left by a previously confirmed closed guest.
   * A crash with an unknown native outcome keeps its exact journal fenced. */
  async purgeClosedProviderSessions(removed: (owner: HostedNativeProviderGrantOwner) => boolean): Promise<void> {
    const store = new HostedAgentStore(this.#options.store);
    for (const record of store.list()) if (record.owner.providerGrant && removed(record.owner.providerGrant)
      && this.#canPurgeNativeRecord(store, record)) {
      await purgeHostedAgentStorage({ root: this.#options.root, store, key: record.key, leaseId: record.leaseId });
    }
  }
  async purgeClosedRelayedGuestSessions(authorityId: string, backendId: string): Promise<void> {
    const store = new HostedAgentStore(this.#options.store);
    for (const record of store.list()) if (record.owner.trust === "guest"
      && (record.owner.authorityId === authorityId && record.owner.backendId === backendId || record.owner.authorityId.startsWith(`${authorityId}:member:`))
      && this.#canPurgeNativeRecord(store, record)) await purgeHostedAgentStorage({ root: this.#options.root, store, key: record.key, leaseId: record.leaseId });
  }
  #canPurgeNativeRecord(store: HostedAgentStore, record: import("@joko/store").HostedNativeSessionRecord): boolean {
    if (this.#derivations.hasPhysicalOwner(record.key)) return false;
    if (record.state === "closed" || record.state === "purging") return true;
    const derivation = record.derivation;
    if (!derivation || derivation.adopted || this.host.hasNativeDerivation(derivation.sourceKey, derivation.operationId)) return false;
    const source = store.find(derivation.sourceKey);
    return source === undefined || source.state === "closed" || source.state === "purging";
  }
  authenticate(context: HandlerContext): HostedAgentPrincipal | Promise<HostedAgentPrincipal> {
    if ((context.requestHeader.get("authorization") ?? "").startsWith("ProviderShareGuest ")) {
      if (!this.#options.authenticateGuest) throw new ConnectError("Provider sharing authorization is unavailable.", Code.Unauthenticated);
      return this.#options.authenticateGuest(context);
    }
    return this.#authenticateOwner(context);
  }
  #sharedGroup(backendId: string, providerId: string) {
    const grouped = this.#factories.get(backendId)?.ordinaryTasksOnly ? undefined : this.#options.resolveSharedProvider?.(backendId, providerId);
    if (grouped && (grouped.catalog.backendId !== backendId || grouped.catalog.providers.length !== 1
      || grouped.catalog.providers[0]?.providerId !== providerId || grouped.models.some(model => model.providerId !== providerId))) {
      throw new HostedAgentHostError("UNAVAILABLE");
    }
    return grouped;
  }
  /** Exact public Provider snapshot for an already remote-enabled native factory. */
  shareableProvider(backendId: string, providerId: string) {
    const grouped = this.#sharedGroup(backendId, providerId);
    if (grouped) {
      const assertComputer = this.settings.captureComputer(), assertProvider = this.settings.captureProvider(backendId, providerId);
      const assertCurrent = () => { assertComputer(); assertProvider(); grouped.assertCurrent(); };
      assertCurrent();
      if (!grouped.models.length) throw new HostedAgentHostError("UNAVAILABLE");
      const allowed = modelFilter(this.settings.modelIds(backendId, providerId));
      const models = grouped.models.filter(model => allowed(model.modelId));
      const catalog = create(contract.HostedAgentBackendCatalogSchema, { ...grouped.catalog,
        providers: grouped.catalog.providers.map(provider => ({ ...provider, subscriptionFingerprint: "", publicProviderFamily: "", manageableModels: [],
          models: provider.models.filter(model => allowed(model.key?.modelId ?? "")) })) });
      assertCurrent();
      return { ...grouped, models, catalog, assertCurrent };
    }
    const factory = this.#factories.get(backendId); if (!factory || factory.isolatedGuests?.() !== true || !factory.providerIds().includes(providerId)) throw new HostedAgentHostError("UNAVAILABLE");
    const assertComputer = this.settings.captureComputer(), assertProvider = this.settings.captureProvider(backendId, providerId);
    const assertCurrent = () => { assertComputer(); assertProvider(); if (factory.isolatedGuests?.() !== true || !factory.providerIds().includes(providerId)) throw new HostedAgentHostError("UNAVAILABLE"); };
    assertCurrent(); const available = factory.models().filter(model => model.providerId === providerId);
    if (!available.length) throw new HostedAgentHostError("UNAVAILABLE");
    const allowed = modelFilter(this.settings.modelIds(backendId, providerId));
    const models = this.#speedCatalog(backendId, available.filter(model => allowed(model.modelId)));
    const descriptor = factory.describe?.(), provider = descriptor?.providers?.find(item => item.providerId === providerId);
    const catalog = create(contract.HostedAgentBackendCatalogSchema, { backendId, instanceGeneration: BigInt(this.#options.store.getBackend(backendId).descriptor.instanceGeneration), displayName: factory.displayName ?? backendId, nativeAdapterKind: descriptor?.adapterKind ?? "", nodeId: this.#options.nodeId ?? "",
      version: factory.version?.() ?? "", capabilities: [...(factory.capabilities?.().values() ?? [])].map(toProtoCapability), maxRuns: this.settings.limits().perDevice,
      providers: [{ providerId, displayName: providerId, accessKind: provider?.accessKind ?? "", accessProduct: provider?.accessProduct ?? "",
        remoteInvocationEnabled: true, connected: true, models: models.map(model => toProtoModelDescriptor(backendId, model)) }] });
    assertCurrent();
    return { models, catalog, assertCurrent };
  }
  #speedCatalog(backendId: string, models: readonly ProviderModel[]) {
    const store = this.#options.store;
    return subscriptionSpeedCatalog(store, store.getBackend(backendId).descriptor, models, this.#options.providerGroups?.()?.store);
  }
  assertOwnerAccount(account: contract.ProviderSharingOwnerAccount): void {
    const { backendId, providerId, backendInstanceGeneration } = account;
    const factory = this.#factories.get(backendId);
    this.settings.captureComputer()();
    this.settings.captureProvider(backendId, providerId)();
    if (!factory || factory.ordinaryTasksOnly || !factory.providerIds().includes(providerId)
      || BigInt(this.#options.store.getBackend(backendId).descriptor.instanceGeneration) !== backendInstanceGeneration
      || !(this.#sharedGroup(backendId, providerId)?.models ?? factory.models()).some(model =>
        model.providerId === providerId && this.settings.allowsModel(backendId, providerId, model.modelId))) {
      throw new ConnectError("Refresh the Provider directory.", Code.FailedPrecondition);
    }
  }
  sharedModelAccess(backendId: string, providerId: string) {
    // The owner edits the group's range before the Provider and member
    // restrictions apply. An empty group must not expose the anchor's models.
    const group = this.#sharedGroup(backendId, providerId);
    const factory = this.#factories.get(backendId);
    const models = group?.models ?? (factory ? this.#speedCatalog(backendId, factory.models().filter(model => model.providerId === providerId)) : []);
    // Isolated plugin tasks can be shared without supporting a metered
    // account. Never infer budget support from the presence of a model.
    return { models: models.map(model => toProtoModelDescriptor(backendId, model)),
      supportsMemberLimits: !!group || !!factory && !factory.ordinaryTasksOnly };
  }
  sharingUsage(query: import("@joko/store").ProviderGroupUsageQuery) {
    return new ProviderGroupUsageStore(this.#options.store, `provider-sharing:${this.#options.nodeId ?? "node"}`)
      .rows(query);
  }
  async #readEngineAccount(principal: HostedAgentPrincipal, command: HostedEngineAccountCommand, signal: AbortSignal): Promise<HostedEngineAccountState | null> {
    const factory = this.#factories.get(command.backendId);
    if (principal.trust !== "owner" || principal.providerGrant || principal.localApplication || command.providerId !== command.backendId) {
      throw new HostedAgentHostError("ACCESS_DENIED");
    }
    if (!factory?.ordinaryTasksOnly || !factory.readEngineAccount) return null;
    const access = this.captureWorkflowReadAccess(principal, command);
    const assertRoute = () => {
      access(); signal.throwIfAborted(); this.assertGuestSelection(principal, command);
      if (this.#factories.get(command.backendId) !== factory || !factory.models().some(model => model.providerId === command.providerId && model.modelId === command.modelId)) {
        throw new HostedAgentHostError("UNAVAILABLE");
      }
    };
    assertRoute();
    const store = new HostedAgentStore(this.#options.store), key = store.key({ authorityId: principal.id, deviceId: principal.deviceId, trust: principal.trust,
      backendId: command.backendId, sessionId: command.sessionId, targetId: command.targetId, nativeSessionId: command.nativeSessionId });
    const original = store.find(key), binding = original?.binding;
    if (!original || !binding || original.derivation || original.owner.providerGrant || (original.state !== "ready" && original.state !== "closed")) return null;
    const result = await factory.readEngineAccount(`hosted-session:${key}`, command.providerId, command.modelId, signal);
    assertRoute();
    const current = store.assertLease(key, original.leaseId);
    if (current.derivation || current.owner.providerGrant || current.state !== original.state || current.storageKey !== original.storageKey
      || current.binding?.opaqueRef !== binding.opaqueRef || current.binding.nativeSessionId !== binding.nativeSessionId || current.binding.generation !== binding.generation) {
      throw new HostedAgentHostError("CONFLICT");
    }
    return result;
  }
  captureWorkflowReadAccess(principal: HostedAgentPrincipal, input: Pick<HostedAgentOpen, "backendId" | "providerId">): () => void {
    const generation = this.#options.store.getBackend(input.backendId).descriptor.instanceGeneration;
    const computer = this.settings.captureComputer(), provider = this.settings.captureProvider(input.backendId, input.providerId);
    const assertCurrent = (): void => {
      principal.assertCurrent(); computer(); provider();
      if (this.#options.store.getBackend(input.backendId).descriptor.instanceGeneration !== generation) throw new HostedAgentHostError("UNAVAILABLE");
      if (principal.trust === "guest") {
        const grant = principal.providerGrant;
        if (!grant || grant.backendId !== input.backendId || grant.providerId !== input.providerId) throw new HostedAgentHostError("ACCESS_DENIED");
        grant.assertCurrent();
      }
    };
    assertCurrent(); return assertCurrent;
  }
  assertGuestSelection(principal: HostedAgentPrincipal, input: Pick<HostedAgentOpen, "backendId" | "providerId" | "modelId">): void {
    if (!this.settings.allowsModel(input.backendId, input.providerId, input.modelId)) throw new HostedAgentHostError("ACCESS_DENIED");
    if (principal.trust !== "guest") { principal.assertCurrent(); return; }
    const grant = principal.providerGrant; if (!grant || grant.backendId !== input.backendId || grant.providerId !== input.providerId
      || !grant.modelIds.includes(input.modelId)) throw new HostedAgentHostError("ACCESS_DENIED");
    principal.assertCurrent(); grant.assertCurrent();
    const models = grant.groupMember ? this.#factories.get(input.backendId)?.models().filter(model => model.providerId === input.providerId) ?? []
      : this.shareableProvider(input.backendId, input.providerId).models;
    if (!models.some(model => model.modelId === input.modelId)) throw new HostedAgentHostError("UNAVAILABLE");
  }
  #authenticateOwner(context: HandlerContext): HostedAgentPrincipal {
    let connection: ReturnType<ConnectionManager["authenticate"]>;
    try { connection = this.#options.connections.authenticate(context.requestHeader.get("authorization") ?? undefined); }
    catch { throw new ConnectError("Authentication is required.", Code.Unauthenticated); }
    return { id: `owner:${connection.id}`, deviceId: connection.deviceId, trust: "owner",
      assertCurrent: () => { this.#options.connections.fence(connection); } };
  }
  readonly #inferenceAccess = (principal: HostedAgentPrincipal, request: HostedNativeInferenceRequest): (() => void) => {
    const factory = this.#factories.get(request.backendId);
    if (!factory || factory.ordinaryTasksOnly || !this.#options.inferNativeText || principal.trust === "guest" && factory.isolatedGuests?.() !== true) throw new HostedAgentHostError("UNAVAILABLE");
    const assertComputer = this.settings.captureComputer(), assertProvider = this.settings.captureProvider(request.backendId, request.providerId);
    return () => {
      principal.assertCurrent(); principal.providerGrant?.assertCurrent(); assertComputer(); assertProvider();
      const descriptor = this.#options.store.getBackend(request.backendId).descriptor;
      if (descriptor.instanceGeneration !== request.backendInstanceGeneration
        || !descriptor.models.some(model => model.providerId === request.providerId && model.modelId === request.modelId
          && (!request.images?.length || model.supportsImages))
        || !factory.models().some(model => model.providerId === request.providerId && model.modelId === request.modelId
          && (!request.images?.length || model.supportsImages))) throw new HostedAgentHostError("UNAVAILABLE");
      this.assertGuestSelection(principal, request);
    };
  };
  readonly #infer = async (principal: HostedAgentPrincipal, request: HostedNativeInferenceRequest, signal: AbortSignal): Promise<string> => {
    const assertAccess = this.#inferenceAccess(principal, request), infer = this.#options.inferNativeText!;
    const owner = new AbortController(), active = AbortSignal.any([owner.signal, signal]);
    const assertCurrent = () => {
      active.throwIfAborted(); assertAccess();
    };
    const assertModelAllowed = (providerId: string, modelId: string) => {
      if (providerId !== request.providerId || modelId !== request.modelId) throw new HostedAgentHostError("ACCESS_DENIED");
      assertCurrent();
    };
    assertCurrent();
    if (principal.trust === "owner" && !principal.meteredByGroup) this.ownerLimits.assertAllowed(request);
    else if (!principal.providerGrant?.groupMember) principal.providerGrant?.assertBudget?.(request.modelId);
    const checkReserve = await this.#readReserve(principal, request, undefined, active);
    assertCurrent(); checkReserve();
    const timer = setInterval(() => { try { assertCurrent(); } catch (error) { owner.abort(error); } }, 100); timer.unref();
    try {
      const result = await infer(request.backendId, { system: request.system, user: request.user, providerId: request.providerId, modelId: request.modelId,
        backendInstanceGeneration: request.backendInstanceGeneration, timeoutMs: request.timeoutMs, signal: active, assertCurrent, assertModelAllowed,
        ...(request.maxTokens === undefined ? {} : { maxTokens: request.maxTokens }),
        ...(request.images === undefined ? {} : { images: request.images.map(image => ({ data: Buffer.from(image.data, "base64"), mimeType: image.mimeType })) }) });
      assertCurrent(); return result;
    } finally { clearInterval(timer); owner.abort(); }
  };
  readonly #authorize: HostedAgentHostOptions["authorize"] = (principal, input) => {
    principal.assertCurrent();
    if (principal.localApplication) return this.#authorizeLocalApplication(principal, input);
    const assertComputer = this.settings.captureComputer(), factory = this.#factories.get(input.backendId);
    if (!factory) throw new HostedAgentHostError("UNAVAILABLE");
    // The group owner consumes switch offers before dispatching to a member.
    // A raw switch token has no authority at the native plugin engine.
    if (factory.ordinaryTasksOnly && (
      input.groupSwitch !== undefined || principal.providerGrant?.reshare
      || (principal.trust === "guest" && (
        input.groupMember || principal.providerGrant?.groupMember
        || !principal.providerGrant?.recipient || factory.isolatedGuests?.() !== true
      ))
    )) throw new HostedAgentHostError("ACCESS_DENIED");
    this.assertGuestSelection(principal, input);
    // An owner may change among its explicitly remote-enabled Providers. A
    // shared grant supplies only its selected Provider to a dedicated factory.
    const providerIds = principal.trust === "guest" ? [input.providerId] : factory.providerIds().filter(providerId => this.settings.providerEnabled(input.backendId, providerId));
    const permissions = new Map(providerIds.map(providerId => [providerId, this.settings.captureProvider(input.backendId, providerId)]));
    const assertModelAllowed = (providerId: string, modelId: string) => {
      if (this.#factories.get(input.backendId) !== factory) throw new HostedAgentHostError("UNAVAILABLE");
      this.assertGuestSelection(principal, { backendId: input.backendId, providerId, modelId });
      assertComputer(); const assertProvider = permissions.get(providerId); if (!assertProvider) throw new HostedAgentHostError("ACCESS_DENIED"); assertProvider();
      if (!factory.models().some(model => model.providerId === providerId && model.modelId === modelId)) throw new HostedAgentHostError("UNAVAILABLE");
    };
    assertModelAllowed(input.providerId, input.modelId);
    const owner = principal.trust === "owner" && !principal.meteredByGroup && !factory.ordinaryTasksOnly;
    const assertBudget = owner
      ? (_model: string, providerId = input.providerId) => this.ownerLimits.assertAllowed({ backendId: input.backendId, providerId })
      : principal.providerGrant?.groupMember ? undefined : principal.providerGrant?.assertBudget;
    assertBudget?.(input.modelId);
    const applicationEfforts = () => factory.models().find(model => model.providerId === input.providerId && model.modelId === input.modelId)?.thinkingLevels ?? [];
    if (input.localApplicationTools && input.effort && !applicationEfforts().includes(input.effort)) throw new HostedAgentHostError("ACCESS_DENIED");
    const modelIds = factory.models().filter(model => model.providerId === input.providerId
      && this.settings.allowsModel(input.backendId, input.providerId, model.modelId)
      && (principal.trust !== "guest" || principal.providerGrant?.modelIds.includes(model.modelId))).map(model => model.modelId);
    const recipient = principal.providerGrant?.recipient;
    const relay = principal.trust === "guest" && !principal.meteredByGroup && !recipient && principal.providerGrant?.groupMember;
    const attribution = relay ? { memberKey: "relay", partyId: principal.deviceId, partyName: "Relay", scope: "provider-relay" }
      : recipient && !principal.providerGrant?.groupMember ? {
        memberKey: recipient.shareId, partyId: recipient.memberId, partyName: recipient.name, scope: "provider-sharing"
      } : undefined;
    const ledger = attribution ? new ProviderGroupUsageStore(this.#options.store, attribution.scope + ":" + (this.#options.nodeId ?? "node")) : undefined;
    const turnId = (callId: string) => createHash("sha256").update(JSON.stringify([principal.id, input.runId, callId])).digest("hex");
    return { root: this.#options.root, store: new HostedAgentStore(this.#options.store), slots: this.slots, artifactCapacityBytes: this.#options.artifactCapacityBytes,
      ...(owner ? { usage: {
        begin: (callId: string, modelId: string, baseline: import("@joko/core").UsageSnapshot | undefined, providerId: string) =>
          this.ownerLimits.begin(turnId(callId), { backendId: input.backendId, providerId }, modelId, baseline),
        finish: (callId: string, observation: import("@joko/core").UsageSnapshot | undefined) =>
          this.ownerLimits.finish(turnId(callId), observation, Date.now())
      } } : ledger && attribution ? { usage: {
        begin: (callId: string, modelId: string, baseline: import("@joko/core").UsageSnapshot | undefined) => ledger.captureNative(turnId(callId), [{
          group: { backendId: input.backendId, providerId: input.providerId }, memberKey: attribution.memberKey,
          nodeId: this.#options.nodeId ?? "node", nodeName: "Provider", partyId: attribution.partyId, partyName: attribution.partyName,
          agentKind: factory.describe?.().adapterKind ?? "native", backendId: input.backendId, providerId: input.providerId, modelId }], baseline, false),
        finish: (callId: string, observation: import("@joko/core").UsageSnapshot | undefined) => { ledger.finishNative(turnId(callId), observation, Date.now()); }
      } } : {}),
      modelIds, applicationEfforts, assertCurrent: () => { principal.assertCurrent(); assertComputer(); }, assertModelAllowed,
      allowFast: providerId => subscriptionFastAllowed(this.#options.store, this.#options.store.getBackend(input.backendId).descriptor,
        providerId, principal.meteredByGroup || principal.providerGrant?.groupMember || principal.trust === "owner" && input.groupMember
          ? undefined : this.#options.providerGroups?.()?.store),
      resolveReserve: (providerId, controller) => this.effectiveReserve(principal, { backendId: input.backendId, providerId }, controller),
      readReserve: (selection, controller, signal) =>
        this.#readReserve(principal, { backendId: input.backendId, ...selection }, controller, signal),
      // The recipient owns this preference. Never read or edit the granting
      // account's personal working window, including on a shared group member.
      ...(principal.trust === "guest" && principal.providerGrant && !input.localApplicationTools ? {
        settleWorkingContext: ({ providerId, modelId, workingContextTokens }) => {
          principal.assertCurrent(); assertModelAllowed(providerId, modelId);
          const model = factory.models().find(item => item.providerId === providerId && item.modelId === modelId);
          if (!model || !factory.capabilities?.().get("model.working_context")?.supported
            || model.declaredOutputModalities && !model.declaredOutputModalities.includes("text")
            || workingContextTokens === undefined || !Number.isSafeInteger(workingContextTokens)
            || workingContextTokens < 1_000 || workingContextTokens > 100_000_000) throw new HostedAgentHostError("ACCESS_DENIED");
          const ceiling = model.contextWindowMax ?? (model.contextWindowSource !== "estimated" ? model.contextWindow : undefined);
          return ceiling && ceiling > 0 ? Math.min(ceiling, workingContextTokens) : workingContextTokens;
        }
      } : {}),
      ...(assertBudget ? { assertBudget } : {}),
      createAdapter: creation => { principal.assertCurrent(); assertModelAllowed(creation.providerId, input.modelId);
        assertBudget?.(input.modelId);
        return factory.create({ ...creation, providerIds, assertModelAllowed }); } };
  };

  #authorizeLocalApplication(principal: HostedAgentPrincipal, input: HostedAgentOpen): ReturnType<HostedAgentHostOptions["authorize"]> {
    const factory = this.#factories.get(input.backendId);
    const hostToolsOnly = factory?.ordinaryTasksOnly === true;
    if (
      principal.trust !== "guest"
      || !factory
      || factory.isolatedGuests?.() !== true
      || (hostToolsOnly && (factory.hostToolsOnly?.() !== true || input.workspace.mcpEnabled === true))
    ) throw new HostedAgentHostError("ACCESS_DENIED");
    const generation = this.#options.store.getBackend(input.backendId).descriptor.instanceGeneration;
    const assertModelAllowed = (providerId: string, modelId: string) => {
      principal.assertCurrent();
      if (providerId !== input.providerId || modelId !== input.modelId) throw new HostedAgentHostError("ACCESS_DENIED");
      if (this.#options.store.getBackend(input.backendId).descriptor.instanceGeneration !== generation
        || factory.isolatedGuests?.() !== true
        || (hostToolsOnly && factory.hostToolsOnly?.() !== true)
        || !factory.providerIds().includes(providerId)
        || !factory.models().some(model => model.providerId === providerId && model.modelId === modelId)) {
        throw new HostedAgentHostError("UNAVAILABLE");
      }
    };
    const assertCurrent = () => assertModelAllowed(input.providerId, input.modelId);
    assertCurrent();
    const applicationEfforts = () => factory.models().find(model => model.providerId === input.providerId && model.modelId === input.modelId)?.thinkingLevels ?? [];
    if (input.effort && !applicationEfforts().includes(input.effort)) throw new HostedAgentHostError("ACCESS_DENIED");
    return {
      root: this.#options.root, store: new HostedAgentStore(this.#options.store), slots: this.slots, applicationEfforts,
      artifactCapacityBytes: this.#options.artifactCapacityBytes, modelIds: [input.modelId], assertCurrent, assertModelAllowed,
      createAdapter: creation => {
        assertCurrent();
        return factory.create({
          ...creation,
          providerIds: [input.providerId],
          assertModelAllowed,
          ...(hostToolsOnly ? { hostToolsOnly: true as const } : {})
        });
      }
    };
  }
}
