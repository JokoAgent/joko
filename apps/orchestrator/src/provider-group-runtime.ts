import { createHash } from "node:crypto";
import { createClient } from "@connectrpc/connect";
import { create } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import type { ProviderAccountUsageSnapshot, ProviderModel } from "@joko/core";
import { ProviderGroupStore, ProviderGroupUsageStore, type OperationalStore, type ProviderGroupKey, type ProviderGroupMember } from "@joko/store";
import type { BackendInstanceRegistry } from "./backend-instance-registry.js";
import type { HostedAgentSources } from "./hosted-agent-sources.js";
import { ProviderGroupDirectory, type ProviderGroupDirectorySource } from "./provider-group-directory.js";
import { ScheduleScriptUsage } from "./schedule-script-usage.js";
import { ownerUsageHistorySources } from "./provider-usage-history.js";
import { serveProviderShareChange } from "./provider-share-management.js";
import { ProviderSettingsManager } from "./provider-settings-management.js";
import type { ProviderSharingHost } from "./provider-sharing-host.js";
import { ScheduleScriptDevices, serveProviderScriptRead } from "./schedule-script-device.js";
import type { ScheduleScriptSettings } from "./schedule-script-settings.js";
import { ProviderGroupQuotaReader } from "./provider-group-quota.js";
import { ProviderGroupLeases } from "./provider-group-leases.js";
import { ProviderGroupRouter } from "./provider-group-router.js";
import { ProviderGroupService, type ProviderGroupSessionPort } from "./provider-group-service.js";
import { ProviderGroupUsage } from "./provider-group-usage.js";
import type { ProviderGroupConnectOptions } from "./provider-group-connect-service.js";
import type { ProviderSharingDirectoryPort, ProviderSharingRecipient } from "./provider-sharing-ports.js";
import { fromGroupAccountUsage, toGroupAccountUsage, toGroupStrategy } from "./provider-group-wire.js";
import { toProtoCapability, toProtoModelDescriptor } from "./proto-mapper.js";
import { ProviderGroupGuestSwitch } from "./provider-group-guest-switch.js";
import type { HostedAgentPrincipal } from "./hosted-agent-host.js";
import type { ProviderGroupNativeCapture } from "./provider-group-hosted.js";
import { ProviderGroupRemoteRouter } from "./provider-group-remote.js";
import { ProviderGroupReporter } from "./provider-group-reporter.js";
import { TaskModelGroups } from "./task-model-groups.js";
import { isPublicProviderFamily } from "./public-provider-family.js";
import { LocalOpenAiPools, type LocalOpenAiAccountIdentity } from "./local-openai-pool.js";
import { ACP_ENGINE_KIND } from "./extension-acp-adapter.js";
import { subscriptionSpeedCatalog } from "./provider-fast-policy.js";

export interface ProviderGroupRuntimeOptions {
  readonly store: OperationalStore; readonly registry: BackendInstanceRegistry; readonly sources: HostedAgentSources;
  readonly nodeId: string; readonly nodeName: () => string; readonly sessions: ProviderGroupSessionPort;
  readonly ownerGeneration: () => string;
  readonly publicProviderFamily?: (backendId: string, providerId: string) => string | undefined;
  readonly taskModelEnabled?: (backendId: string, providerId: string, modelId: string) => boolean;
  readonly openAiAccount?: (backendId: string, providerId: string, modelId: string) => LocalOpenAiAccountIdentity | undefined;
  readonly readAccountUsage: (backendId: string, providerId: string, signal: AbortSignal) => Promise<ProviderAccountUsageSnapshot | undefined>;
  readonly peekAccountUsage?: (backendId: string, providerId: string) => ProviderAccountUsageSnapshot | undefined;
  readonly readPluginModel?: (backendId: string, providerId: string, modelId: string, signal: AbortSignal) =>
    Promise<import("./provider-group-directory.js").PluginModelState | undefined>;
  /** Count active turns on the native execution node, including direct and
   * hosted use. This is not the count of open native sessions. */
  readonly activeTurns: (backendId: string, providerId: string) => number;
  readonly assertRemoteAllowed: (key: ProviderGroupKey) => void;
  readonly scriptSettings?: ScheduleScriptSettings;
  readonly sharingHost?: ProviderSharingHost;
  readonly refreshSources?: (signal: AbortSignal) => Promise<void>;
  readonly sharing?: ProviderSharingDirectoryPort;
  readonly ownedRecipients?: (group: ProviderGroupKey) => readonly ProviderSharingRecipient[];
  readonly now?: () => number; readonly log?: (event: Readonly<Record<string, unknown>>) => void;
}
export interface ProviderGroupTaskMember {
  readonly group: ProviderGroupKey; readonly memberKey: string; readonly nodeId: string; readonly nodeName: string;
  readonly backendId: string; readonly providerId: string; readonly modelId: string; readonly quotaReadable: boolean;
}
export class ProviderGroupRuntime {
  readonly providerSettings: ProviderSettingsManager;
  readonly scriptUsage: ScheduleScriptUsage;
  readonly scriptDevices: ScheduleScriptDevices;
  readonly store: ProviderGroupStore; readonly usage: ProviderGroupUsage; readonly service: ProviderGroupService;
  readonly directory: ProviderGroupDirectory; readonly router: ProviderGroupRouter; readonly leases: ProviderGroupLeases;
  readonly guestSwitch: ProviderGroupGuestSwitch;
  readonly remote: ProviderGroupRemoteRouter;
  readonly reporter: ProviderGroupReporter;
  readonly taskModels: TaskModelGroups;
  readonly localOpenAiPools: LocalOpenAiPools;
  readonly #remoteRunning = new Map<string, number>();
  readonly #options: ProviderGroupRuntimeOptions;
  nodeName(): string { return this.#options.nodeName(); }
  allowsCollaborationMember(key: string, backendId: string, providerId: string, modelId: string, queuedDeviceMember?: string): boolean {
    const source = this.sources().find(row => row.key === key && row.backendId === backendId && row.providerId === providerId
      && row.kind !== "share" && row.models.some(model => model.modelId === modelId));
    if (!source) return false;
    if (source.kind === "device" && source.remotelyEnabled && source.key === queuedDeviceMember) return true;
    if (!source.available) return false;
    source.assertCurrent();
    return true;
  }
  async sharedQuota(key: ProviderGroupKey, signal: AbortSignal, { cachedOnly }: { cachedOnly: boolean }): Promise<readonly contract.ProviderSharingQuotaAccount[]> {
    signal.throwIfAborted(); const generation = this.#options.ownerGeneration(), snapshot = this.store.snapshot(key);
    if (cachedOnly && snapshot.config) return [];
    const assertCurrent = () => {
      signal.throwIfAborted(); if (generation !== this.#options.ownerGeneration() || this.store.snapshot(key).revision !== snapshot.revision) throw new Error("Provider group changed.");
    };
    const read = async (backendId: string, providerId: string, kind: "local" | "device" | "share", sourceKey?: string) => {
      assertCurrent();
      if (kind === "share") return create(contract.ProviderSharingQuotaAccountSchema, { state: "unsupported" });
      const source = this.sources().find(source => source.backendId === backendId && source.providerId === providerId && (!sourceKey || source.key === sourceKey));
      if (!source?.available) return create(contract.ProviderSharingQuotaAccountSchema, { state: "offline" });
      source.assertCurrent();
      const value = cachedOnly ? this.#options.peekAccountUsage?.(backendId, providerId)
        : kind === "local" ? await this.#options.readAccountUsage(backendId, providerId, signal) : await (async () => {
        const captured = this.#options.sources.captureGroupPeer(backendId), client = createClient(contract.ProviderGroupService, captured.transport);
        const result = await client.getProviderSchedulingState({ key: { backendId: captured.nativeBackendId, providerId }, modelId: "" }, { signal });
        captured.assertCurrent(); return fromGroupAccountUsage(result.accountUsage);
      })();
      assertCurrent(); source.assertCurrent();
      return create(contract.ProviderSharingQuotaAccountSchema, { state: value ? "ready" : "unsupported",
        usage: value ? toGroupAccountUsage({ ...value, providerId: "shared-provider" }) : undefined });
    };
    const tasks = snapshot.config?.members.map(member => read(member.backendId, member.providerId, member.kind, member.key))
      ?? [read(key.backendId, key.providerId, "local")];
    const result = await Promise.allSettled(tasks); assertCurrent();
    return result.map(value => value.status === "fulfilled" ? value.value : create(contract.ProviderSharingQuotaAccountSchema, { state: "unavailable" }));
  }
  taskMember(sessionId: string): ProviderGroupTaskMember | undefined {
    const binding = this.store.binding(sessionId); if (!binding) return undefined;
    const member = this.store.snapshot(binding.group).config?.members.find(member => member.key === binding.memberKey); if (!member) return undefined;
    const source = this.sources().find(source => source.backendId === binding.backendId && source.providerId === binding.providerId);
    return { group: binding.group, memberKey: member.key, nodeId: member.nodeId, nodeName: member.displayName, backendId: binding.backendId,
      providerId: binding.providerId, modelId: binding.modelId, quotaReadable: source !== undefined && source.kind !== "share" && source.nodeId === member.nodeId && source.nativeBackendId === member.nativeBackendId };
  }
  async ownerTaskQuota(backendId: string, providerId: string, signal: AbortSignal) {
    return this.#options.readAccountUsage(backendId, providerId, signal);
  }
  async taskAccountUsage(sessionId: string, signal: AbortSignal): Promise<{ readonly member: ProviderGroupTaskMember; readonly snapshot?: ProviderAccountUsageSnapshot } | undefined> {
    const member = this.taskMember(sessionId); if (!member) return undefined; if (!member.quotaReadable) return { member };
    const source = this.sources().find(source => source.backendId === member.backendId && source.providerId === member.providerId); if (!source) return { member };
    source.assertCurrent(); const snapshot = source.kind === "local" ? await this.#options.readAccountUsage(member.backendId, member.providerId, signal) : await (async () => {
      const captured = this.#options.sources.captureGroupPeer(member.backendId), client = createClient(contract.ProviderGroupService, captured.transport);
      const state = await client.getProviderSchedulingState({ key: { backendId: captured.nativeBackendId, providerId: member.providerId }, modelId: member.modelId }, { signal }); captured.assertCurrent(); return fromGroupAccountUsage(state.accountUsage);
    })();
    signal.throwIfAborted(); source.assertCurrent(); const current = this.taskMember(sessionId);
    if (!current || JSON.stringify(current) !== JSON.stringify(member)) throw new Error("The task Provider group member changed.");
    return { member, ...(snapshot ? { snapshot } : {}) };
  }
  constructor(options: ProviderGroupRuntimeOptions) {
    this.#options = options; const now = options.now ?? Date.now;
    this.guestSwitch = new ProviderGroupGuestSwitch(now); options.sources.installGroupSwitch(this.guestSwitch);
    this.store = new ProviderGroupStore(options.store, options.nodeId);
    options.sources.installGroupStore(this.store);
    this.usage = new ProviderGroupUsage(this.store, new ProviderGroupUsageStore(options.store, options.nodeId), now);
    this.scriptDevices = new ScheduleScriptDevices(options.sources);
    this.scriptUsage = new ScheduleScriptUsage({
      nodeId: options.nodeId, ownerGeneration: () => options.ownerGeneration(),
      readAccountUsage: (backendId, providerId, signal) => options.readAccountUsage(backendId, providerId, signal),
      peekAccountUsage: options.peekAccountUsage,
      sources: () => this.sources(),
      group: (backendId, providerId) => this.store.snapshot({ backendId, providerId }),
      groupState: (group, member) => ({
        running: this.leases.count(member.key, member.kind === "local" ? options.activeTurns(member.backendId, member.providerId) :
          this.#remoteRunning.get(member.key)),
        cooling: this.store.cooling(group, now()),
        quota: member.kind === "local" ? options.peekAccountUsage?.(member.backendId, member.providerId) : undefined
      }),
      history: ownerUsageHistorySources(options.store, options.nodeId, this.usage.usage, options.ownedRecipients)
    });
    const quotas = new ProviderGroupQuotaReader({ now,
      readLocal: (member, signal) => options.readAccountUsage(member.backendId, member.providerId, signal),
      readRemote: async (member, signal) => {
        const captured = options.sources.captureGroupPeer(member.backendId);
        const client = createClient(contract.ProviderGroupService, captured.transport);
        const state = await client.getProviderSchedulingState({ key: { backendId: captured.nativeBackendId, providerId: member.providerId }, modelId: "" }, { signal });
        captured.assertCurrent(); this.#remoteRunning.set(member.key, state.activeTurns);
        return fromGroupAccountUsage(state.accountUsage, { includeBuckets: true });
      } });
    this.directory = new ProviderGroupDirectory({ sources: () => this.sources(), quotas, ownerGeneration: options.ownerGeneration,
      modelEnabled: options.taskModelEnabled,
      readPluginModel: async (member, modelId, signal) => {
        if (member.kind === "local") return options.readPluginModel?.(member.backendId, member.providerId, modelId, signal);
        if (member.kind !== "device") return undefined;
        const captured = options.sources.captureGroupPeer(member.backendId);
        if (captured.nativeBackendId !== member.nativeBackendId) return undefined;
        const state = await createClient(contract.ProviderGroupService, captured.transport).getProviderSchedulingState({
          key: { backendId: member.nativeBackendId, providerId: member.providerId }, modelId, includePluginModel: true
        }, { signal });
        captured.assertCurrent(); this.#remoteRunning.set(member.key, state.activeTurns);
        return state.pluginModel;
      },
      running: source => source.kind === "local" ? options.activeTurns(source.backendId, source.providerId) : this.#remoteRunning.get(source.key) ?? 0,
      ...(options.refreshSources ? { refresh: options.refreshSources } : {}), ...(options.sharing ? { sharing: options.sharing } : {}) });
    this.localOpenAiPools = new LocalOpenAiPools(this.store, this.directory);
    this.taskModels = new TaskModelGroups({ store: options.store, ownerId: options.nodeId, directory: this.directory,
      ownerGeneration: options.ownerGeneration, modelEnabled: options.taskModelEnabled ?? (() => true), now,
      readCapacity: async (source, signal) => {
        if (source.kind === "local") {
          const usage = await options.readAccountUsage(source.backendId, source.providerId, signal);
          return usage && { usage };
        }
        if (source.kind !== "device" || !source.remotelyEnabled || source.remoteGroup || source.received) return;
        const captured = options.sources.captureGroupPeer(source.backendId);
        if (captured.nativeBackendId !== source.nativeBackendId) return;
        const state = await createClient(contract.ProviderGroupService, captured.transport).getProviderSchedulingState({
          key: { backendId: source.nativeBackendId, providerId: source.providerId }, includeCapacityWeights: true
        }, { signal });
        signal.throwIfAborted();
        captured.assertCurrent();
        const usage = fromGroupAccountUsage(state.accountUsage, { includeBuckets: true, includePlan: true });
        return usage && { usage, weights: state.capacityWeights };
      } });
    this.leases = new ProviderGroupLeases(now);
    this.remote = new ProviderGroupRemoteRouter({ store: this.store, sources: options.sources, directory: this.directory, leases: this.leases,
      localNodeId: options.nodeId, ownerGeneration: options.ownerGeneration });
    this.router = new ProviderGroupRouter(this.store, this.directory, this.leases, now, this.remote);
    this.service = new ProviderGroupService({ router: this.router, sessions: options.sessions, ...(options.sharing ? { sharing: options.sharing } : {}),
      providerRestarting: member => member.kind === "share"
        ? !!member.received && options.sharing?.providerRestarting?.(member.received) === true
        : member.kind === "device" && options.sources.providerRestarting?.(member) === true,
      ...(options.ownedRecipients ? { ownedRecipients: options.ownedRecipients } : {}), ...(options.log ? { log: options.log } : {}) });
    this.providerSettings = new ProviderSettingsManager({
      nodeId: options.nodeId, service: this.service, store: options.store, sources: () => this.sources(),
      ownerGeneration: () => options.ownerGeneration(), assertRemoteAllowed: options.assertRemoteAllowed,
      ...(options.sharingHost && { sharing: options.sharingHost })
    });
    this.reporter = new ProviderGroupReporter({ groups: this.store, remote: this.remote, leases: this.leases, usage: this.usage, now });
  }
  sources(): readonly ProviderGroupDirectorySource[] {
    const options = this.#options, remote = options.sources.groupCatalog(), remoteIds = new Set(remote.map(source => source.backendId)), result: ProviderGroupDirectorySource[] = [];
    for (const backend of options.registry.descriptors()) {
      if (remoteIds.has(backend.id) || !backend.capabilities.get("turn.stream")?.supported || !backend.capabilities.get("input.text")?.supported) continue;
      const generation = backend.instanceGeneration;
      const providerIds = new Set([...(backend.providers?.map(provider => provider.providerId) ?? []), ...backend.models.map(model => model.providerId)]);
      for (const providerId of providerIds) {
        const provider = backend.providers?.find(provider => provider.providerId === providerId);
        const models = backend.models.filter(model => model.providerId === providerId);
        result.push({ backendId: backend.id, nativeBackendId: backend.id, nativeBackendInstanceGeneration: generation, providerId, key: providerGroupMemberKey(options.nodeId, backend.id, providerId), kind: "local", nodeId: options.nodeId,
          displayName: options.nodeName(), providerName: provider?.displayName ?? providerId, agentKind: backend.adapterKind,
          available: backend.health !== "unavailable" && models.length > 0 && (!provider || ["authenticated", "not_required"].includes(provider.authenticationState)), remotelyEnabled: true, models,
          accessKind: provider?.accessKind, ...providerBrand(provider?.accessKind, provider?.accessProduct, options.publicProviderFamily?.(backend.id, providerId)),
          subscriptionSourceKey: options.sources.subscriptionSourceKey?.(backend.id, providerId),
          ...(options.openAiAccount ? { openAiAccount: (modelId: string) => options.openAiAccount!(backend.id, providerId, modelId) } : {}),
          assertCurrent: () => { const current = options.registry.get(backend.id); if (current.generation !== generation || current.state !== "available") throw new Error("The Provider Backend incarnation changed."); } });
      }
    }
    for (const entry of remote) for (const provider of entry.catalog.providers) {
      if (!entry.catalog.nodeId) continue;
      const models = options.registry.descriptors().find(backend => backend.id === entry.backendId)?.models.filter(model => model.providerId === provider.providerId) ?? [];
      const executionNodeId = entry.catalog.nodeId;
      result.push({ key: providerGroupMemberKey(executionNodeId, entry.source.backendId, provider.providerId, entry.received?.joinId),
        controllerDeviceId: entry.source.controllerDeviceId, remoteGroup: !!provider.group,
        backendId: entry.backendId, nativeBackendId: entry.source.backendId, nativeBackendInstanceGeneration: Number(entry.catalog.instanceGeneration),
        providerId: provider.providerId, kind: entry.received ? "share" : "device", nodeId: executionNodeId,
        displayName: entry.name, providerName: provider.displayName, agentKind: entry.catalog.nativeAdapterKind, available: entry.available && provider.connected,
        remotelyEnabled: provider.remoteInvocationEnabled, models, ...(entry.received ? { received: entry.received } : {}),
        accessKind: provider.accessKind, ...providerBrand(provider.accessKind, provider.accessProduct, provider.publicProviderFamily),
        subscriptionSourceKey: entry.received ? undefined : options.sources.subscriptionSourceKey?.(entry.backendId, provider.providerId),
        assertCurrent: () => {
          if (entry.received) { if (!options.sharing) throw new Error("The Provider share directory is unavailable."); options.sharing.assertReceived(entry.received); }
          else options.sources.captureGroupPeer(entry.backendId).assertCurrent();
          const current = options.sources.groupCatalog().find(source => source.backendId === entry.backendId), currentProvider = current?.catalog.providers.find(item => item.providerId === provider.providerId);
          if (!current?.catalog.nativeAdapterKind || current.catalog.instanceGeneration !== entry.catalog.instanceGeneration
            || !current.available || !currentProvider?.connected || !currentProvider.remoteInvocationEnabled) throw new Error("The Provider source is unavailable.");
        } });
    }
    return result;
  }
  captureHosted(member: ProviderGroupMember, principal: HostedAgentPrincipal, modelIds: readonly string[], assertCurrent: () => void, runId: string, resolveGroup = false): ProviderGroupNativeCapture {
    const options = this.#options;
    if (member.kind === "share") {
      const sharing = options.sharing; if (!sharing || !member.received) throw new Error("The original Provider share authority is unavailable.");
      const capture = sharing.captureNative(member.received, sharing.localSourceDeviceId, principal.providerGrant?.recipient);
      const current = () => { assertCurrent(); capture.assertCurrent(); };
      return { client: capture.client, assertCurrent: current, close: capture.close };
    }
    if (principal.trust === "guest") {
      if (principal.localApplication && principal.localApplicationController || principal.providerGrant?.applicationGroup) {
        if (member.kind !== "device" || modelIds.length !== 1 || resolveGroup && !principal.localApplication) throw new Error("Invalid application route.");
        const source = this.directory.sourceForMember(member);
        if (!source || principal.localApplication && source.controllerDeviceId !== principal.localApplicationController) throw new Error("The paired device is unavailable.");
        return options.sources.captureGuestForGroup(member.backendId, { applicationId: principal.id, resolveGroup },
          member.providerId, modelIds, assertCurrent, principal.providerGrant?.purgeRequested ?? principal.localApplicationRetired);
      }
      const recipient = principal.providerGrant?.recipient; if (!recipient) throw new Error("The original guest recipient is unavailable.");
      return options.sources.captureGuestForGroup(member.backendId, recipient, member.providerId, modelIds, assertCurrent, principal.providerGrant?.purgeRequested);
    }
    const captured = options.sources.captureNativeForGroup(member.backendId, runId);
    return { client: captured.client, poller: captured.pool.poller, assertCurrent: () => { assertCurrent(); captured.assertCurrent(); },
      close: async (requestedRunId, signal) => {
        if (requestedRunId !== runId) throw new Error("The native group cleanup belongs to another run.");
        await captured.close(signal);
      } };
  }
  connectOptions(authenticate: ProviderGroupConnectOptions["authenticate"]): ProviderGroupConnectOptions {
    return { service: this.service, usage: this.usage, taskModels: this.taskModels, localOpenAiPools: this.localOpenAiPools, authenticate, assertRemoteAllowed: this.#options.assertRemoteAllowed,
      manageProviderSettings: (bytes, apply, signal, check) => this.providerSettings.serve(bytes, apply, signal, check),
      readScriptProviders: (bytes, signal, check) => serveProviderScriptRead({
        usage: this.scriptUsage, settings: this.#options.scriptSettings, sources: () => this.sources(),
        assertRemoteAllowed: this.#options.assertRemoteAllowed
      }, bytes, signal, check),
      ...(this.#options.sharingHost && { manageProviderShare: (bytes, signal, check) => serveProviderShareChange({
        host: this.#options.sharingHost!, nodeId: this.#options.nodeId, sources: () => this.sources(),
        assertRemoteAllowed: this.#options.assertRemoteAllowed
      }, bytes, signal, check) }),
      memberAccountUsage: (key, revision, memberKey, signal) => this.memberAccountUsage(key, revision, memberKey, signal),
      schedulingState: async (key, modelId, signal, includePluginModel) => {
        this.#options.assertRemoteAllowed(key);
        if (includePluginModel) {
          const pluginModel = await this.#options.readPluginModel?.(key.backendId, key.providerId, modelId, signal);
          signal.throwIfAborted(); this.#options.assertRemoteAllowed(key);
          return { activeTurns: this.#options.activeTurns(key.backendId, key.providerId), pluginModel };
        }
        const accountUsage = await this.#options.readAccountUsage(key.backendId, key.providerId, signal);
        return { activeTurns: this.#options.activeTurns(key.backendId, key.providerId), ...(accountUsage ? { accountUsage } : {}) };
      }, ...(this.#options.now ? { now: this.#options.now } : {}) };
  }
  /** Owner settings read only the expanded member, through its original live source. */
  async memberAccountUsage(key: ProviderGroupKey, revision: bigint, memberKey: string, signal: AbortSignal): Promise<{
    readonly state: 'ready' | 'unsupported' | 'offline' | 'shared'; readonly accountUsage?: ProviderAccountUsageSnapshot;
  }> {
    signal.throwIfAborted(); const generation = this.#options.ownerGeneration(), snapshot = this.store.snapshot(key);
    if (snapshot.revision !== revision) throw new Error('The Provider group changed.');
    const member = snapshot.config?.members.find(row => row.key === memberKey);
    if (!member) throw new Error('The original Provider group member is unavailable.');
    const assertCurrent = () => {
      signal.throwIfAborted(); if (generation !== this.#options.ownerGeneration() || this.store.snapshot(key).revision !== revision)
        throw new Error('The Provider group owner or membership changed.');
    };
    assertCurrent(); if (member.kind === 'share') return { state: 'shared' };
    const source = this.sources().find(row => row.key === member.key && row.kind === member.kind && row.backendId === member.backendId
      && row.providerId === member.providerId && row.nativeBackendId === member.nativeBackendId && row.nodeId === member.nodeId);
    if (!source?.available) return { state: 'offline' };
    source.assertCurrent();
    const accountUsage = member.kind === 'local' ? await this.#options.readAccountUsage(member.backendId, member.providerId, signal) : await (async () => {
      const captured = this.#options.sources.captureGroupPeer(member.backendId);
      if (captured.nativeBackendId !== member.nativeBackendId) throw new Error('The original Provider source changed.');
      const result = await createClient(contract.ProviderGroupService, captured.transport).getProviderSchedulingState({
        key: { backendId: member.nativeBackendId, providerId: member.providerId }, modelId: ''
      }, { signal });
      captured.assertCurrent(); return fromGroupAccountUsage(result.accountUsage);
    })();
    assertCurrent(); source.assertCurrent();
    return accountUsage ? { state: 'ready', accountUsage } : { state: 'unsupported' };
  }
  decorateCatalog(catalog: contract.GetHostedAgentCatalogResponse): contract.GetHostedAgentCatalogResponse {
    return { ...catalog, backends: catalog.backends.map(backend => ({ ...backend, providers: backend.providers.map(provider => {
      if (backend.nativeAdapterKind === ACP_ENGINE_KIND) return provider;
      const group = this.store.snapshot({ backendId: backend.backendId, providerId: provider.providerId }).config;
      const grouped = group ? this.sharedProvider(backend.backendId, provider.providerId) : undefined;
      return { ...provider, ...(grouped ? { models: grouped.models.map(model => toProtoModelDescriptor(backend.backendId, model)) } : {}),
        group: group ? { $typeName: "joko.v1.ProviderGroupSummary" as const, strategy: toGroupStrategy(group.strategy), autoSwitch: group.autoSwitch, allowFast: group.allowFast,
        memberCount: new Set(group.members.map(member => member.nodeId)).size } : undefined };
    }) })) };
  }
  sharedProvider(backendId: string, providerId: string): { readonly catalog: contract.HostedAgentBackendCatalog; readonly models: readonly ProviderModel[]; assertCurrent(): void } | undefined {
    const group = this.store.snapshot({ backendId, providerId }); if (!group.config) return undefined;
    const backend = this.#options.registry.get(backendId).descriptor, sources = this.sources();
    if (backend.adapterKind === ACP_ENGINE_KIND) return undefined;
    const members = group.config.members.flatMap(member => {
      const source = sources.find(source => source.key === member.key);
      if (!source?.available || member.paused || source.kind !== "local" && !source.remotelyEnabled) return [];
      try { source.assertCurrent(); } catch { return []; } return [source];
    });
    const byModel = new Map<string, ProviderModel>();
    for (const source of members) for (const model of source.models) {
      if (this.directory.modelEnabled(source, model.modelId)) byModel.set(model.logicalId ?? model.modelId, { ...model, providerId });
    }
    const models = subscriptionSpeedCatalog(this.#options.store, backend, [...byModel.values()], this.store);
    const provider = backend.providers?.find(provider => provider.providerId === providerId);
    const assertCurrent = () => {
      const current = this.store.snapshot({ backendId, providerId });
      if (current.revision !== group.revision || !current.config || !this.sources().some(source => members.some(member => member.key === source.key) && source.available)) throw new Error("The shared Provider group changed.");
    };
    return { models, assertCurrent, catalog: create(contract.HostedAgentBackendCatalogSchema, { backendId, instanceGeneration: BigInt(backend.instanceGeneration), displayName: backend.displayName, nativeAdapterKind: backend.adapterKind, nodeId: this.#options.nodeId,
      capabilities: [...backend.capabilities.values()].map(toProtoCapability), version: backend.version,
      providers: [{ providerId, displayName: provider?.displayName ?? providerId, connected: models.length > 0, remoteInvocationEnabled: true,
        accessKind: provider?.accessKind ?? "", accessProduct: provider?.accessProduct ?? "", models: models.map(model => toProtoModelDescriptor(backendId, model)),
        group: { strategy: toGroupStrategy(group.config.strategy), autoSwitch: group.config.autoSwitch, allowFast: group.config.allowFast,
          memberCount: new Set(group.config.members.map(member => member.nodeId)).size } }] }) };
  }
  async close(): Promise<void> { this.guestSwitch.clear(); await this.reporter.close(); await this.service.close(); }
}
export function providerGroupMemberKey(nodeId: string, nativeBackendId: string, providerId: string, joinId?: string): string {
  return "member-" + createHash("sha256").update(JSON.stringify([nodeId, nativeBackendId, providerId, joinId ?? null])).digest("hex").slice(0, 32);
}
export { providerGroupDefaultMember } from "./provider-group-directory.js";
function providerBrand(accessKind: string | undefined, product: string | undefined, family?: string): { readonly brand?: string } {
  if (family && isPublicProviderFamily(family)) return { brand: family };
  if (accessKind !== "subscription") return {};
  switch (product?.trim().toLowerCase()) {
    case "claude": case "claude code": return { brand: "anthropic" };
    case "chatgpt": case "codex": return { brand: "openai" };
    default: return {};
  }
}
