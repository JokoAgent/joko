import { createHash, randomUUID } from "node:crypto";
import { fromProtoModelTokenPrices, fromProtoModelReferenceTariff } from "./model-pricing-projection.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fromJson, toJson, type JsonValue } from "@bufbuild/protobuf";
import { createClient, Code, ConnectError } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { CAPABILITIES, JokoError, NATIVE_TEXT_INFERENCE_STANDARD_MAX_TIMEOUT_MS, type AdapterContext, type BackendDescriptor, type Capability, type ProviderModel, type ToolCall, type NativeToolAuthorizationDecision,
  type ApprovedSkillSeed, type NativeSkillPolicyResolver, type ArtifactMentionResolver, type ProviderAccountUsageSnapshot } from "@joko/core";
import { HostedAgentSourceAdapter, HostedAgentConnectionPool, type HostedAgentDeviceSource } from "@joko/adapter-hosted";
import { claudeNativeDerivationOperationId } from "@joko/adapter-claude-code";
import { HostedAgentSettings } from "./hosted-agent-settings.js";
import { NotFoundError, SessionRuntimeHandoffStore, TaskShareStore, type ConnectionRecord, type OperationalStore } from "@joko/store";
import type { BackendInstanceRegistry } from "./backend-instance-registry.js";
import type { PairedCodexRoute } from "./paired-codex-queue.js";
import { DevicePeerAuthorityError, originalDeviceControlRelation, type DevicePeerOwner } from "./device-peer-owner.js";
import type { SessionHost } from "./session-host.js";
import { ACP_ENGINE_KIND } from "./extension-acp-adapter.js";
import { ScheduleCatalogReads, type ScheduledEngineRoute } from "./schedule-engine-catalog.js";
import type { HostedAgentExecutorPolicy } from "./hosted-agent-executor.js";
import { HostedAgentConnectClient } from "./hosted-agent-connect-client.js";
import { HostedAgentPoller } from "./hosted-agent-poller.js";
import { ExecutorWorkspace } from "./hosted-agent-workspace.js";
import { HostedAgentProjection } from "./hosted-agent-projection.js";
import { boundHostedWorkflowProgress, decodeHostedWorkflowProgress } from "./hosted-agent-workflow-wire.js";
import type { BackgroundWorkflowReadInput, BackgroundTaskOutputResult } from "@joko/core";
import type { HostedNativeCommand } from "@joko/adapter-hosted";
import { createHostedAgentPeerTransport } from "./hosted-agent-peer-transport.js";
import { createHostedAgentSourceController } from "./hosted-agent-source-controller.js";
import { fromProtoCapability, fromProtoTimestamp, toProtoModelDescriptor } from "./proto-mapper.js";
import { offersSubscription, subscriptionModelCoveredBy, validSubscriptionFingerprint, type CapturedSubscriptionFingerprint } from "./paired-subscription-catalog.js";
import { isPublicProviderFamily } from "./public-provider-family.js";
import { snapshotSourceProjectFiles } from "./hosted-agent-project-files.js";
import { hostedDirectoryId } from "./hosted-agent-directories.js";
import { snapshotSourceInstructions } from "./hosted-agent-source-instructions.js";
import { HostedAgentSourceResources } from "./hosted-agent-source-resources.js";
import { prepareSourceWorkspaceInput } from "./hosted-agent-source-input.js";
import { HostedAgentSourceAttachments } from "./hosted-agent-source-attachments.js";
import { HostedAgentSourceMcp } from "./hosted-agent-source-mcp.js";
import { COLLABORATION_TOOL_POLICY_ID } from "./session-helper-tool-provider.js";
import type { McpRouter } from "./mcp-router.js";
import { join } from "node:path";
import type { RuntimeTextResourceSeed } from "./resource-manager.js";
import type { SourceProjectFilesOptions } from "./hosted-agent-project-files.js";
import type { CommandConcurrencyGate } from "@joko/runtime-governance";
import type { HostedAgentClaudeWebFetchOptions } from "./hosted-agent-claude-web-network.js";
import { nativeTextInferenceImages, type BlobRef } from "@joko/core";
import type { ProviderSharingDirectoryPort, ProviderSharingReceivedEntry, ProviderSharingReceivedIdentity, ProviderSharingRecipient } from "./provider-sharing-ports.js";
import { providerSharingBackendId } from "./provider-sharing-ports.js";
import { sharedModelSource } from "./provider-sharing-budget.js";
import { createProviderGroupPeerTransport } from "./provider-group-peer.js";
import { pairedProviderReader } from "./schedule-script-device.js";
import { pairedProviderShareManager } from "./provider-share-management.js";
import { pairedProviderSettings } from "./provider-settings-management.js";
import { fromGroupAccountUsage } from "./provider-group-wire.js";
import { createHostedAgentGuestPeerCapture } from "./hosted-agent-guest-peer-capture.js";
import type { ProviderGroupGuestSwitch } from "./provider-group-guest-switch.js";
import type { ProviderGroupStore } from "@joko/store";
import { captureHostedAgentPeerWorkspace, type HostedAgentPeerWorkspace } from "./hosted-agent-peer-workspace.js";
import { snapshotPeerSourceProject } from "./hosted-agent-peer-project-files.js";
import type { RemoteExecutionRouter } from "./remote-execution-router.js";

const SCOPE = "hosted-sources.v1";
const FORWARDED = new Set(["session.resume", "session.detach", "session.tree", "session.fork", "session.clone", "session.side_chat", "turn.stream", "turn.abort", "turn.steer", "turn.follow_up", "input.text",
  "input.image", "model.list", "model.switch", "model.effort", "model.fast_mode", "permission.modes", "permission.change", "plan_mode", "context.usage", "context.compact",
  "context.auto_compact", "context.auto_retry", "workspace.files", "workspace.files.watch", "workspace.files.write", "workspace.diff", "workspace.generated_files",
  "runtime.commands", "runtime.tools", "runtime.user_shell", "interaction.permission", "interaction.question", "interaction.plan_review", "workspace.extra_dirs",
  "subagents.list", "subagents.detail", "subagents.transcript", "subagents.stop", "subagents.steer", "subagents.follow_up", "subagents.resume",
  "background.tasks", "background.tasks.cancel", "session.rewind", "session.rewind_to_start"]);
interface SourceRecord {
  readonly format: 1;
  readonly source: HostedAgentDeviceSource;
  readonly deviceName: string;
  readonly catalog: JsonValue;
  readonly remoteControlEnabled: boolean;
  readonly received?: ProviderSharingReceivedIdentity;
}
interface SourceEntry { readonly id: string; record: SourceRecord; catalog: contract.HostedAgentBackendCatalog; available: boolean; }
type SubscriptionRoute = Pick<contract.ModelSourceRoute, "backendId" | "providerId" | "modelId">;
interface SubscriptionModelCoverage { readonly duplicateSubscriptionSource?: SubscriptionRoute; readonly coveredSubscriptionSource?: SubscriptionRoute; }
interface Pool { readonly client: HostedAgentConnectClient; readonly poller: HostedAgentPoller; readonly assertCurrent: () => void; }
interface WorkspaceRetirement {
  mcp?: HostedAgentSourceMcp;
  peer?: HostedAgentPeerWorkspace;
  flight?: Promise<void>;
}
export interface HostedAgentSourcesOptions {
  readonly readHostWake?: import("./sleep-aware.js").ReadHostWake;
  readonly modelEnabled?: (backendId: string, providerId: string, modelId: string) => boolean;
  readonly subscriptionProviderIds?: (backendId: string) => readonly string[] | undefined;
  readonly remoteExecution?: Pick<RemoteExecutionRouter, "workspace">;
  readonly store: OperationalStore; readonly peers: DevicePeerOwner; readonly registry: BackendInstanceRegistry;
  readonly host: SessionHost; readonly temporaryRoot: string; readonly readPolicy: (context: AdapterContext) => HostedAgentExecutorPolicy;
  readonly commandConcurrencyGate?: CommandConcurrencyGate;
  readonly resolveCodexExecutable?: () => Promise<string | undefined>;
  readonly readBlob: (blob: BlobRef) => Promise<Uint8Array>;
  readonly reviewTool?: (context: AdapterContext, call: ToolCall, signal: AbortSignal, assertCurrent: () => void, policy: HostedAgentExecutorPolicy) => Promise<NativeToolAuthorizationDecision>;
  readonly resolveTextResources?: (context: AdapterContext, nativeKind: string) => Promise<readonly RuntimeTextResourceSeed[]>;
  readonly resolveNativeSkills?: (context: AdapterContext, signal: AbortSignal, nativeKind: string) => Promise<readonly ApprovedSkillSeed[]>;
  readonly resolveNativeSkillPolicy?: NativeSkillPolicyResolver;
  readonly resolveFile?: (blob: BlobRef, context: AdapterContext) => Promise<string>;
  readonly resolveArtifactMention?: ArtifactMentionResolver;
  readonly mcpRouter?: McpRouter;
  readonly includeToolPolicy?: (context: AdapterContext, policyId: string) => boolean;
  readonly resolveMemoryPrompt?: (context: AdapterContext) => string | undefined;
  readonly resourceAllowed?: SourceProjectFilesOptions["resourceAllowed"];
  readonly resolveProxy?: HostedAgentClaudeWebFetchOptions["resolveProxy"];
  readonly environmentProxyForTarget?: HostedAgentClaudeWebFetchOptions["environmentProxyForTarget"];
  readonly sharing?: ProviderSharingDirectoryPort;
  readonly sourceDeviceId?: string;
}
const runFile = promisify(execFile);

/** Owns durable model-source identities independently of browser Connections
 * and local native installations. Discovery never creates a product task. */
export class HostedAgentSources {
  readonly #options: HostedAgentSourcesOptions;
  readonly #entries = new Map<string, SourceEntry>();
  readonly #scheduledCatalogs = new ScheduleCatalogReads();
  readonly #peerSubscriptions = new Map<string, { fingerprints: Map<string, string>; assertCurrent(): void }>();
  #localSubscriptions = new Map<string, Map<string, CapturedSubscriptionFingerprint>>();
  #localSubscriptionRefresh?: Promise<void>;
  readonly #refreshing = new Map<string, Promise<void>>();
  readonly #workerRefreshes = new Set<Promise<boolean>>();
  #sharedRefresh: Promise<void> | undefined;
  readonly #pools = new Map<string, { readonly generation: string; readonly pool: Pool }>();
  readonly #retiringPollers = new Set<Promise<void>>();
  readonly #connectionPools = new Map<string, HostedAgentConnectionPool>();
  #groupSwitch?: ProviderGroupGuestSwitch;
  #groupStore?: ProviderGroupStore;
  readonly #preparedGroupMembers = new Map<string, string>();
  readonly #sessionCredentialConsents = new Set<string>();
  readonly #contextGuards = new WeakMap<AdapterContext, () => void>();
  readonly #attachments?: HostedAgentSourceAttachments;
  #closed = false;
  #discoveryClosed = false;
  #transportShutdown?: Promise<void>;
  constructor(options: HostedAgentSourcesOptions) {
    this.#options = options;
    if (options.resolveFile && options.resolveArtifactMention) this.#attachments = new HostedAgentSourceAttachments({ store: options.store,
      root: join(options.temporaryRoot, "inputs"), resolveFile: options.resolveFile, resolveArtifactMention: options.resolveArtifactMention, assertContext: context => this.#assertContext(context) });
  }
  installGroupSwitch(value: ProviderGroupGuestSwitch): void { if (this.#groupSwitch && this.#groupSwitch !== value) throw new Error("The Source group switch owner changed."); this.#groupSwitch = value; }
  installGroupStore(value: ProviderGroupStore): void { this.#groupStore = value; }
  prepareGroupMember(sessionId: string, backendId: string): void { this.#preparedGroupMembers.set(sessionId, backendId); }
  async initialize(): Promise<void> {
    await this.#attachments?.initialize();
    const received = this.#receivedGrants();
    for (const row of this.#options.store.listSettingsByKeyPrefix("service", SCOPE, "source:")) {
      let record = parseRecord(row.value);
      const id = record.received ? providerSharingBackendId(record.received.joinId, record.received.nativeBackendId) : sourceId(record.source);
      if (row.key !== `source:${id}`) throw new Error("The saved native source identity conflicts.");
      const saved = parseCatalog(record.catalog, record.source.backendId), catalog = publicCatalog(saved, !record.received);
      if (saved.providers.some((provider, i) => provider.subscriptionFingerprint || provider.publicProviderFamily !== catalog.providers[i]!.publicProviderFamily)) {
        record = { ...record, catalog: toJson(contract.HostedAgentBackendCatalogSchema, catalog) };
        this.#options.store.setSetting("service", SCOPE, row.key, record);
      }
      const entry = { id, record, catalog, available: false };
      this.#retireWithdrawnCatalog(entry, received.get(id));
      this.#retireRevokedDeviceCatalog(entry);
      this.#entries.set(id, entry); await this.#install(entry);
    }
  }
  source(backendId: string): HostedAgentDeviceSource | undefined { return this.#entries.get(backendId)?.record.source; }
  sourceKind(backendId: string): "device" | "share" | undefined { const entry = this.#entries.get(backendId); return entry ? entry.record.received ? "share" : "device" : undefined; }
  captureHistoryForkTarget(backendId: string, providerId: string, modelId: string, controllerDeviceId: string): () => void {
    const entry = this.#entries.get(backendId);
    if (!entry || entry.record.received || entry.record.source.controllerDeviceId !== controllerDeviceId) throw new Error("Choose a model on the original controller's paired execution device.");
    const authority = this.#options.peers.captureBinding(controllerDeviceId, entry.record.source.targetDeviceId, ["native_agents"]);
    const check = () => {
      authority.assertCurrent(["native_agents"]);
      if (this.#entries.get(backendId) !== entry || !this.modelAvailable(backendId, providerId, modelId)) throw new Error("The paired history fork model is no longer authorized.");
    };
    check(); return check;
  }
  captureCardModelTarget(backendId: string, providerId: string, modelId: string, controllerDeviceId: string): () => void {
    const entry = this.#entries.get(backendId), received = entry?.record.received;
    if (!received) return this.captureHistoryForkTarget(backendId, providerId, modelId, controllerDeviceId);
    const sharing = this.#options.sharing;
    if (!sharing || received.providerId !== providerId) throw new Error("The shared card model is unavailable.");
    const check = () => {
      sharing.assertReceived(received);
      if (this.#entries.get(backendId) !== entry || !this.modelAvailable(backendId, providerId, modelId)) throw new Error("The shared card model is no longer available.");
    };
    check(); return check;
  }
  isReadyPairedPiBackend(backendId: string): boolean {
    const entry = this.#entries.get(backendId);
    return entry !== undefined && entry.available && entry.record.remoteControlEnabled
      && entry.record.received === undefined && entry.catalog.nativeAdapterKind === "pi";
  }
  checkScheduledEngine(route: ScheduledEngineRoute, signal: AbortSignal): Promise<() => void> | undefined {
    const entry = this.#entries.get(route.backendId);
    if (!entry || entry.record.received || entry.catalog.nativeAdapterKind !== ACP_ENGINE_KIND) return;
    const pool = this.#pool(entry.record.source);
    const nativeId = entry.record.source.backendId;
    const nativeGeneration = entry.catalog.instanceGeneration;
    const generation = this.#options.store.getBackend(entry.id).descriptor.instanceGeneration;
    const matches = (catalog: contract.HostedAgentBackendCatalog) => catalog.backendId === nativeId
      && catalog.nativeAdapterKind === ACP_ENGINE_KIND && catalog.instanceGeneration === nativeGeneration
      && catalog.providers.some(provider => provider.connected && provider.remoteInvocationEnabled
        && provider.providerId === route.providerId && provider.models.some(model => model.key?.modelId === route.modelId));
    const assertCurrent = () => {
      signal.throwIfAborted();
      pool.assertCurrent();
      if (this.#discoveryClosed || this.#entries.get(entry.id) !== entry || !entry.available || entry.record.received
        || !entry.record.remoteControlEnabled || !matches(entry.catalog)
        || this.#options.store.getBackend(entry.id).descriptor.instanceGeneration !== generation) {
        throw new Error("The paired engine route changed before schedule admission.");
      }
    };
    return this.#scheduledCatalogs.read(pool, signal, assertCurrent, active => pool.client.catalog(active)).then(snapshot => {
      assertCurrent();
      const candidates = snapshot.backends.filter(backend => backend.backendId === nativeId);
      if (!snapshot.remoteControlEnabled || snapshot.backends.length > 64 || candidates.length !== 1
        || !matches(parseCatalog(toJson(contract.HostedAgentBackendCatalogSchema, candidates[0]!), nativeId))) {
        throw new Error("The paired engine no longer offers the scheduled model.");
      }
      return assertCurrent;
    });
  }
  groupCatalog(): readonly { readonly backendId: string; readonly source: HostedAgentDeviceSource; readonly name: string;
    readonly available: boolean; readonly catalog: contract.HostedAgentBackendCatalog; readonly received?: ProviderSharingReceivedIdentity }[] {
    return [...this.#entries.values()].map(entry => {
      const authorized = this.#peerRelationAllowed(entry);
      return { backendId: entry.id, source: entry.record.source, name: entry.record.deviceName,
        available: authorized && entry.available && entry.record.remoteControlEnabled,
        catalog: authorized ? entry.catalog : { ...entry.catalog, providers: [] },
        ...(entry.record.received ? { received: entry.record.received } : {}) };
    });
  }
  async reconcileDeviceAuthority(deviceId?: string): Promise<void> {
    if (this.#closed) return;
    const retired: string[] = [];
    for (const entry of this.#entries.values()) {
      if (entry.record.received !== undefined) continue;
      if (deviceId !== undefined && entry.record.source.targetDeviceId !== deviceId && entry.record.source.controllerDeviceId !== deviceId) continue;
      if (this.#retireRevokedDeviceCatalog(entry)) retired.push(entry.id);
    }
    for (const id of retired) {
      await this.#options.registry.refresh(id).catch(() => undefined);
    }
  }
  /** Script reads require their own capability on the original owned route. */
  captureProviderScriptReader(backendId: string) {
    const { authority, check } = this.#providerAccess(backendId, "read");
    return pairedProviderReader(this.#options.peers, authority, check);
  }
  captureProviderShareManager(backendId: string) {
    const { authority, check } = this.#providerAccess(backendId, "members");
    return { read: pairedProviderReader(this.#options.peers, authority, check),
      change: pairedProviderShareManager(this.#options.peers, authority, check) };
  }
  captureProviderSettings(backendId: string) {
    const { authority, check } = this.#providerAccess(backendId, "settings");
    return pairedProviderSettings(this.#options.peers, authority, check);
  }
  #providerAccess(backendId: string, mode: "read" | "members" | "settings") {
    const entry = this.#entries.get(backendId);
    if (!entry || entry.record.received || !entry.available || !entry.record.remoteControlEnabled || !entry.catalog.nodeId) {
      throw new Error("The paired Provider source is unavailable.");
    }
    const { source } = entry.record, catalog = entry.catalog;
    const authority = this.#options.peers.captureBinding(source.controllerDeviceId, source.targetDeviceId,
      mode === "settings" ? ["native_agents", "provider_settings_manage"]
        : mode === "members" ? ["native_agents", "provider_script_read", "provider_share_manage"] : ["native_agents", "provider_script_read"]);
    return { authority, check: () => {
      if (this.#closed || this.#entries.get(backendId) !== entry || entry.catalog !== catalog || entry.record.received ||
        !entry.available || !entry.record.remoteControlEnabled || entry.record.source.targetDeviceId !== source.targetDeviceId ||
        entry.record.source.controllerDeviceId !== source.controllerDeviceId || entry.record.source.backendId !== source.backendId) {
        throw new Error("The original paired Provider source changed.");
      }
    } };
  }
  /** An owner-only coordinator uses the exact existing Device route. A
   * received Provider grant cannot obtain group management or quota access. */
  captureGroupPeer(backendId: string) {
    const entry = this.#entries.get(backendId); if (!entry || entry.record.received || !entry.catalog.nodeId) throw new Error("The group owner Device route is unavailable.");
    const authority = this.#options.peers.captureBinding(entry.record.source.controllerDeviceId, entry.record.source.targetDeviceId, ["native_agents"]);
    return { transport: createProviderGroupPeerTransport({ owner: this.#options.peers, authority }), assertCurrent: () => authority.assertCurrent(["native_agents"]),
      ownerNodeId: entry.catalog.nodeId, nativeBackendId: entry.record.source.backendId };
  }
  async #readAccountUsage(entry: SourceEntry, generation: number, providerId: string, requestSignal?: AbortSignal): Promise<ProviderAccountUsageSnapshot> {
    const catalog = entry.catalog;
    const provider = catalog.providers.find(value => value.providerId === providerId);
    const timeout = AbortSignal.timeout(5_000), signal = requestSignal === undefined ? timeout : AbortSignal.any([requestSignal, timeout]);
    const assertCurrent = (): void => {
      signal.throwIfAborted();
      if (this.#closed || this.#entries.get(entry.id) !== entry || entry.catalog !== catalog || !entry.available
        || entry.record.received || !entry.record.remoteControlEnabled || !provider?.connected || !provider.remoteInvocationEnabled
        || !catalog.capabilities.some(capability => capability.name === contract.capabilityNames.providerAccountUsage
          && capability.support === contract.CapabilitySupport.SUPPORTED)
        || this.#options.store.getBackend(entry.id).descriptor.instanceGeneration !== generation) {
        throw new Error("The original Device account usage route is unavailable.");
      }
    };
    assertCurrent();
    const captured = this.captureGroupPeer(entry.id);
    const client = createClient(contract.ProviderGroupService, captured.transport);
    const result = await client.getProviderSchedulingState({ key: { backendId: captured.nativeBackendId, providerId } }, { signal });
    assertCurrent(); captured.assertCurrent();
    const snapshot = fromGroupAccountUsage(result.accountUsage, { includeBuckets: true });
    if (snapshot === undefined || snapshot.providerId !== providerId) throw new Error("The original Device account usage is unavailable.");
    return snapshot;
  }
  resolveGroupMember(nodeId: string, nativeBackendId: string, providerId: string): string | undefined {
    return [...this.#entries.values()].find(entry => entry.catalog.nodeId === nodeId && entry.record.source.backendId === nativeBackendId
      && !entry.record.received && entry.catalog.providers.some(provider => provider.providerId === providerId))?.id;
  }
  captureNativeForGroup(backendId: string, runId: string) {
    const entry = this.#entries.get(backendId); if (!entry) throw new Error("The group member native source is unavailable.");
    return this.#capture(entry, runId);
  }
  captureGuestForGroup(backendId: string, recipient: ProviderSharingRecipient | { readonly applicationId: string; readonly resolveGroup: boolean },
    providerId: string, modelIds: readonly string[], assertCurrent: () => void, shouldPurge?: () => boolean) {
    const entry = this.#entries.get(backendId); if (!entry || entry.record.received) throw new Error("The owner Device group member is unavailable.");
    const authority = this.#options.peers.captureBinding(entry.record.source.controllerDeviceId, entry.record.source.targetDeviceId, ["native_agents"]);
    return createHostedAgentGuestPeerCapture({ owner: this.#options.peers, authority,
      ...("applicationId" in recipient ? recipient : { recipient }), backendId: entry.record.source.backendId, providerId, modelIds,
      assertCurrent, ...(shouldPurge === undefined ? {} : { shouldPurge }) });
  }
  async refreshShared(signal: AbortSignal): Promise<void> {
    if (this.#closed || this.#discoveryClosed) throw new Error("Native source discovery is closed.");
    const sharing = this.#options.sharing; if (!sharing) return;
    const seen = new Set<string>(), grants = this.#receivedGrants();
    for (const entry of this.#entries.values()) if (this.#retireWithdrawnCatalog(entry, grants.get(entry.id))) await this.#options.registry.refresh(entry.id);
    await Promise.allSettled([...grants.values()].map(async received => {
      if (received.state !== "active") return;
      sharing.assertReceived(received); const sourceDeviceId = this.#options.sourceDeviceId;
      if (!sourceDeviceId) throw new Error("The original Provider source node is unavailable.");
      const captured = sharing.captureNative(received, sourceDeviceId);
      const snapshot = await captured.client.catalog(AbortSignal.any([signal, AbortSignal.timeout(15_000)])); captured.assertCurrent();
      const raw = snapshot.backends.find(backend => backend.backendId === received.nativeBackendId);
      if (!raw) throw new Error("The shared native catalog no longer contains its granted Backend.");
      const catalog = publicCatalog(parseCatalog(toJson(contract.HostedAgentBackendCatalogSchema, raw), received.nativeBackendId), false);
      if (catalog.providers.some(provider => provider.providerId !== received.providerId)) throw new Error("The shared native catalog exceeds its Provider grant.");
      const identity: ProviderSharingReceivedIdentity = { joinId: received.joinId, shareId: received.shareId, memberId: received.memberId, generation: received.generation,
        hostServerId: received.hostServerId, nativeBackendId: received.nativeBackendId, providerId: received.providerId };
      const source = { controllerDeviceId: sourceDeviceId, targetDeviceId: received.hostServerId, backendId: received.nativeBackendId };
      const record: SourceRecord = { format: 1, source, deviceName: received.ownerName, received: identity,
        catalog: toJson(contract.HostedAgentBackendCatalogSchema, catalog), remoteControlEnabled: snapshot.remoteControlEnabled };
      const prior = this.#entries.get(received.backendId), entry = prior ?? { id: received.backendId, record, catalog, available: true };
      entry.record = record; entry.catalog = catalog; entry.available = true; this.#entries.set(entry.id, entry);
      seen.add(received.backendId);
      this.#options.store.setSetting("service", SCOPE, `source:${entry.id}`, record);
      if (prior) await this.#options.registry.refresh(entry.id); else await this.#install(entry);
    }));
    const latest = this.#receivedGrants();
    for (const entry of this.#entries.values()) if (entry.record.received) {
      const received = latest.get(entry.id);
      if (this.#retireWithdrawnCatalog(entry, received) || entry.available && (!seen.has(entry.id) || received?.state !== "active")) {
        entry.available = false; await this.#options.registry.refresh(entry.id);
      }
    }
    signal.throwIfAborted();
  }
  #receivedGrants(): Map<string, ProviderSharingReceivedEntry> {
    return new Map(this.#options.sharing?.listReceived().map(row => [row.backendId, row]));
  }
  #retireWithdrawnCatalog(entry: SourceEntry, current: ProviderSharingReceivedEntry | undefined): boolean {
    const previous = entry.record.received;
    if (!previous || !entry.catalog.providers.length && !entry.available) return false;
    if (current && current.state !== "removed" && current.state !== "paused" && current.shareId === previous.shareId
      && current.generation === previous.generation && current.memberId === previous.memberId && current.hostServerId === previous.hostServerId
      && current.providerId === previous.providerId && current.nativeBackendId === previous.nativeBackendId && current.joinId === previous.joinId) return false;
    entry.available = false;
    entry.catalog = { ...entry.catalog, providers: [] };
    entry.record = { ...entry.record, catalog: toJson(contract.HostedAgentBackendCatalogSchema, entry.catalog) };
    this.#options.store.setSetting("service", SCOPE, `source:${entry.id}`, entry.record);
    return true;
  }
  #peerRelationAllowed(entry: SourceEntry): boolean {
    if (entry.record.received !== undefined) return true;
    const check = (this.#options.peers as Partial<Pick<DevicePeerOwner, "hasActiveRelation">>).hasActiveRelation;
    if (typeof check !== "function") return true;
    return check.call(this.#options.peers, entry.record.source.controllerDeviceId, entry.record.source.targetDeviceId);
  }
  #retireRevokedDeviceCatalog(entry: SourceEntry): boolean {
    if (entry.record.received !== undefined || this.#peerRelationAllowed(entry)) return false;
    this.#peerSubscriptions.delete(entry.id);
    if (!entry.available && !entry.record.remoteControlEnabled && entry.catalog.providers.length === 0) return false;
    entry.available = false;
    entry.catalog = { ...entry.catalog, providers: [] };
    entry.record = { ...entry.record, remoteControlEnabled: false, catalog: toJson(contract.HostedAgentBackendCatalogSchema, entry.catalog) };
    this.#options.store.setSetting("service", SCOPE, `source:${entry.id}`, entry.record);
    return true;
  }
  modelAvailable(backendId: string, providerId: string, modelId: string): boolean | undefined {
    const entry = this.#entries.get(backendId); if (!entry) return undefined;
    if (!this.#peerRelationAllowed(entry)) return false;
    return entry.available && entry.record.remoteControlEnabled && entry.catalog.providers.some(provider => provider.providerId === providerId
      && provider.connected && provider.remoteInvocationEnabled && provider.models.some(model => model.key?.modelId === modelId));
  }
  /** Private, in-memory evidence for an owned catalog. Never persist it in a route or return it to a picker. */
  subscriptionSourceKey(backendId: string, providerId: string): string | undefined {
    if (this.#discoveryClosed) return undefined;
    const entry = this.#entries.get(backendId);
    if (entry) {
      const peer = this.#peerSubscriptions.get(backendId), fingerprint = peer?.fingerprints.get(providerId);
      if (!peer || !fingerprint || !entry.available || !entry.record.remoteControlEnabled || entry.record.received) return undefined;
      try { peer.assertCurrent(); return fingerprint; } catch { return undefined; }
    }
    const captured = this.#localSubscriptions.get(backendId)?.get(providerId);
    if (!captured) return undefined;
    try { captured.assertCurrent(); return captured.fingerprint; } catch { return undefined; }
  }
  subscriptionModelCoverage(backendId: string, providerId: string, modelId: string): SubscriptionModelCoverage | undefined {
    const entry = this.#entries.get(backendId);
    const fingerprint = this.subscriptionSourceKey(backendId, providerId);
    const model = entry?.catalog.providers.find(row => row.providerId === providerId)?.models.find(row => row.key?.modelId === modelId);
    if (!entry || !fingerprint || !model || !model.available) return undefined;
    const enabled = (backend: string, provider: string) => this.#options.modelEnabled?.(backend, provider, modelId) !== false;
    let coveredSource: SubscriptionRoute | undefined;
    const coverage = (candidate: contract.ModelDescriptor, route: SubscriptionRoute) => {
      const covered = subscriptionModelCoveredBy(model, candidate), covers = subscriptionModelCoveredBy(candidate, model);
      if (covers && (covered || !coveredSource)) coveredSource = route;
      // Keep searching for a peer that covers this source when the local computer offers fewer controls.
      return covered ? { duplicateSubscriptionSource: route, coveredSubscriptionSource: coveredSource } : undefined;
    };
    for (const [id, providers] of this.#localSubscriptions) {
      if (!this.#options.registry.adapter(id)) continue;
      const descriptor = this.#options.registry.get(id).descriptor;
      if (descriptor.adapterKind !== entry.catalog.nativeAdapterKind || descriptor.health === "unavailable") continue;
      for (const [provider, proof] of providers) {
        if (proof.fingerprint !== fingerprint || !enabled(id, provider) || this.subscriptionSourceKey(id, provider) !== fingerprint) continue;
        const candidate = descriptor.models.find(row => row.providerId === provider && row.modelId === modelId);
        if (candidate) {
          const result = coverage(toProtoModelDescriptor(id, candidate), { backendId: id, providerId: provider, modelId });
          if (result) return result;
        }
      }
    }
    // Ordering points to an earlier peer only, so equal multi-peer offers cannot hide one another in a cycle.
    for (const [id, peer] of [...this.#peerSubscriptions].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
      const other = this.#entries.get(id);
      if (id >= backendId || !other || other.record.source.targetDeviceId === entry.record.source.targetDeviceId
        || other.record.source.controllerDeviceId !== entry.record.source.controllerDeviceId || other.catalog.nativeAdapterKind !== entry.catalog.nativeAdapterKind) continue;
      for (const [provider, value] of peer.fingerprints) {
        if (value !== fingerprint || this.subscriptionSourceKey(id, provider) !== value || !enabled(id, provider)) continue;
        const candidate = other.catalog.providers.find(row => row.providerId === provider)?.models.find(row => row.key?.modelId === modelId);
        if (candidate?.available) {
          const result = coverage(candidate, { backendId: id, providerId: provider, modelId });
          if (result) return result;
        }
      }
    }
    return coveredSource ? { coveredSubscriptionSource: coveredSource } : undefined;
  }
  #subscriptionProviders(backend: BackendDescriptor): readonly string[] {
    return this.#options.subscriptionProviderIds?.(backend.id) ?? (backend.providers ?? [])
      .filter(row => row.accessKind === "subscription" && row.authenticationState === "authenticated").map(row => row.providerId);
  }
  async #refreshLocalSubscriptions(): Promise<void> {
    if (this.#localSubscriptionRefresh) return this.#localSubscriptionRefresh;
    const audience = this.#options.sourceDeviceId;
    if (!audience || !this.#peerSubscriptions.size) { this.#localSubscriptions.clear(); return; }
    const capture = async () => {
      const current = new Map<string, Map<string, CapturedSubscriptionFingerprint>>();
      const descriptors = this.#options.registry.descriptors().filter(row => !this.#entries.has(row.id) && row.health !== "unavailable");
      await Promise.all(descriptors.flatMap(backend => this.#subscriptionProviders(backend).map(async providerId => {
        const adapter = this.#options.registry.adapter(backend.id);
        if (!adapter?.captureSubscriptionFingerprint) return;
        try {
          const proof = await adapter.captureSubscriptionFingerprint(providerId, audience, AbortSignal.timeout(5_000));
          if (!proof || !validSubscriptionFingerprint(proof.fingerprint)) return;
          const assertCurrent = () => {
            if (this.#options.registry.adapter(backend.id) !== adapter) throw new Error("The subscription Backend changed.");
            const descriptor = this.#options.registry.get(backend.id).descriptor;
            if (descriptor.instanceGeneration !== backend.instanceGeneration || descriptor.health === "unavailable" || !this.#subscriptionProviders(descriptor).includes(providerId)) {
              throw new Error("The subscription Provider changed.");
            }
            proof.assertCurrent();
          };
          assertCurrent();
          const providers = current.get(backend.id) ?? new Map<string, CapturedSubscriptionFingerprint>();
          providers.set(providerId, { fingerprint: proof.fingerprint, assertCurrent }); current.set(backend.id, providers);
        } catch { /* Missing or retired native identity leaves this source individually selectable. */ }
      })));
      this.#localSubscriptions = current;
    };
    this.#localSubscriptionRefresh = capture().finally(() => { this.#localSubscriptionRefresh = undefined; });
    return this.#localSubscriptionRefresh;
  }
  refresh(connection: ConnectionRecord): Promise<void> {
    if (this.#closed || this.#discoveryClosed) return Promise.reject(new Error("Native source discovery is closed."));
    const pending = this.#refreshing.get(connection.deviceId); if (pending) return pending;
    this.#sharedRefresh ??= this.refreshShared(new AbortController().signal).finally(() => { this.#sharedRefresh = undefined; });
    const refreshing = Promise.all([this.#refresh(connection), this.#sharedRefresh]).then(() => undefined)
      .finally(() => { if (this.#refreshing.get(connection.deviceId) === refreshing) this.#refreshing.delete(connection.deviceId); });
    this.#refreshing.set(connection.deviceId, refreshing); return refreshing;
  }
  providerRestarting(member: { backendId: string; nodeId: string; nativeBackendId: string; providerId: string }): boolean {
    const entry = this.#entries.get(member.backendId);
    if (!entry || entry.record.received || entry.catalog.nodeId !== member.nodeId
      || entry.record.source.backendId !== member.nativeBackendId || !entry.record.remoteControlEnabled
      || !entry.catalog.providers.some(provider => provider.providerId === member.providerId && provider.remoteInvocationEnabled)) return false;
    const { controllerDeviceId, targetDeviceId } = entry.record.source;
    return this.#options.peers.providerRestarting(controllerDeviceId, targetDeviceId);
  }
  /** A cached catalog identifies the original route, never a live execution grant. */
  pairedCodexRoute({ backendId, providerId, modelId }: SubscriptionRoute): PairedCodexRoute | undefined {
    const entry = this.#entries.get(backendId);
    if (this.#discoveryClosed || !entry || entry.record.received || entry.catalog.nativeAdapterKind !== "codex"
      || !entry.record.remoteControlEnabled || this.#options.modelEnabled?.(backendId, providerId, modelId) === false) return;
    const provider = entry.catalog.providers.find(row => row.providerId === providerId);
    if (!provider?.connected || !provider.remoteInvocationEnabled || provider.group
      || !provider.models.some(model => model.key?.modelId === modelId)) return;
    const { controllerDeviceId, targetDeviceId } = entry.record.source;
    try {
      const { target, relation } = originalDeviceControlRelation(this.#options.store, controllerDeviceId, targetDeviceId);
      const identity = JSON.stringify([backendId, providerId, modelId, entry.catalog.nodeId, target.revision.toString(), relation.revision.toString()]);
      const route = { identity, targetDeviceId };
      try {
        const owner = this.#options.peers.captureBinding(controllerDeviceId, targetDeviceId, ["native_agents"]);
        return { ...route, generation: owner.identity.routeGeneration,
          refresh: async () => {
            const updated = await this.#refreshPairedSource(backendId, targetDeviceId, 10_000);
            owner.assertCurrent(["native_agents"]);
            return updated && this.modelAvailable(backendId, providerId, modelId) === true;
          } };
      } catch (error) {
        if (error instanceof DevicePeerAuthorityError && error.code === "route_unavailable"
          && (this.#options.peers.offlineForMs(targetDeviceId) ?? 0) < 120_000) {
          return { ...route, providerRestarting: this.#options.peers.providerRestarting(controllerDeviceId, targetDeviceId) };
        }
      }
    } catch { /* Missing or withdrawn authority is not a temporary disconnection. */ }
    return undefined;
  }
  /** Revalidate a known Worker source using its saved controller's live Device grant. */
  async refreshWorkerSource(backendId: string, deviceId: string): Promise<boolean> {
    return this.#refreshPairedSource(backendId, deviceId, 15_000);
  }
  async #refreshPairedSource(backendId: string, deviceId: string, timeoutMs: number): Promise<boolean> {
    const entry = this.#entries.get(backendId);
    if (this.#discoveryClosed || !entry || entry.record.received || entry.record.source.targetDeviceId !== deviceId) return false;
    const previousCatalog = entry.catalog;
    const refresh = (async () => {
      const { catalogs, remoteControlEnabled, assertCurrent } = await this.#pairedCatalog(entry.record.source, timeoutMs);
      if (this.#discoveryClosed) return false;
      const catalog = catalogs.find(value => value.backendId === entry.record.source.backendId);
      if (!catalog) { this.#peerSubscriptions.delete(entry.id); entry.available = false; await this.#options.registry.refresh(entry.id); return false; }
      await this.#publishPairedCatalog(entry.record.source, entry.record.deviceName, catalog, remoteControlEnabled, assertCurrent);
      assertCurrent();
      await this.#refreshLocalSubscriptions();
      return !this.#discoveryClosed;
    })();
    this.#workerRefreshes.add(refresh);
    try { return await refresh; } catch (error) {
      if (entry.catalog === previousCatalog) this.#peerSubscriptions.delete(entry.id);
      throw error;
    } finally { this.#workerRefreshes.delete(refresh); }
  }
  async close(): Promise<void> {
    await this.stopDiscovery(); this.#closed = true;
    await Promise.allSettled([...this.#pools.values()].map(({ pool }) => pool.poller.close()).concat([...this.#retiringPollers]));
    this.#pools.clear();
    for (const pool of this.#connectionPools.values()) pool.close(); this.#connectionPools.clear();
    this.#sessionCredentialConsents.clear();
  }
  /** Drain each original Source lease before retiring the Device transports. */
  releaseTransportSessions(): Promise<void> {
    return this.#transportShutdown ??= (async () => {
      await this.stopDiscovery();
      const results = await Promise.allSettled([...this.#entries.keys()].map(id => this.#options.registry.adapter(id)?.dispose()));
      const errors = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
      if (errors.length) throw new AggregateError(errors, "Native Source shutdown could not confirm all original leases.");
    })().catch(error => { this.#transportShutdown = undefined; throw error; });
  }
  async stopDiscovery(): Promise<void> { this.#discoveryClosed = true; await Promise.allSettled([...this.#refreshing.values(), ...this.#workerRefreshes]); }
  async #pairedCatalog(source: Pick<HostedAgentDeviceSource, "controllerDeviceId" | "targetDeviceId">, timeoutMs = 15_000) {
    const pool = this.#pool(source);
    const snapshot = await pool.client.catalog(AbortSignal.timeout(timeoutMs)); pool.assertCurrent();
    if (snapshot.backends.length > 64) throw new Error("The native source catalog is too large.");
    const catalogs = snapshot.backends.map(catalog => parseCatalog(toJson(contract.HostedAgentBackendCatalogSchema, catalog), catalog.backendId));
    if (new Set(catalogs.map(catalog => catalog.backendId)).size !== catalogs.length) throw new Error("The native source catalog has duplicate identities.");
    return { catalogs, remoteControlEnabled: snapshot.remoteControlEnabled, assertCurrent: pool.assertCurrent };
  }
  async #publishPairedCatalog(source: Pick<HostedAgentDeviceSource, "controllerDeviceId" | "targetDeviceId">, deviceName: string,
    raw: contract.HostedAgentBackendCatalog, remoteControlEnabled: boolean, assertCurrent: () => void): Promise<void> {
    assertCurrent();
    const catalog = publicCatalog(raw, true);
    const identity = { ...source, backendId: catalog.backendId }, id = sourceId(identity);
    const fingerprints = new Map(raw.providers.filter(provider => remoteControlEnabled && offersSubscription(provider) && validSubscriptionFingerprint(provider.subscriptionFingerprint))
      .map(provider => [provider.providerId, provider.subscriptionFingerprint]));
    if (fingerprints.size) this.#peerSubscriptions.set(id, { fingerprints, assertCurrent }); else this.#peerSubscriptions.delete(id);
    const record: SourceRecord = { format: 1, source: identity, deviceName, catalog: toJson(contract.HostedAgentBackendCatalogSchema, catalog), remoteControlEnabled };
    const prior = this.#entries.get(id), entry = prior ?? { id, record, catalog, available: true };
    entry.record = record; entry.catalog = catalog; entry.available = true; this.#entries.set(id, entry);
    this.#options.store.setSetting("service", SCOPE, `source:${id}`, record);
    if (prior) await this.#options.registry.refresh(id); else await this.#install(entry);
  }
  async #refresh(connection: ConnectionRecord): Promise<void> {
    const visible = this.#options.peers.listForCapabilities(connection, ["native_agents"]);
    const outcomes = await Promise.allSettled(visible.map(async device => {
      const source = { controllerDeviceId: connection.deviceId, targetDeviceId: device.targetDeviceId };
      const { catalogs, remoteControlEnabled, assertCurrent } = await this.#pairedCatalog(source);
      for (const catalog of catalogs) {
        assertCurrent();
        await this.#publishPairedCatalog(source, device.displayName, catalog, remoteControlEnabled, assertCurrent);
      }
      return catalogs.map(catalog => sourceId({ ...source, backendId: catalog.backendId }));
    }));
    const seen = new Set(outcomes.flatMap(outcome => outcome.status === "fulfilled" ? outcome.value : []));
    // A failed or incomplete node response does not erase its last known
    // identities. They remain unavailable until an authoritative refresh.
    for (const entry of this.#entries.values()) if (!entry.record.received && entry.record.source.controllerDeviceId === connection.deviceId && !seen.has(entry.id)) {
      entry.available = false; await this.#options.registry.refresh(entry.id);
      this.#peerSubscriptions.delete(entry.id);
    }
    await this.#refreshLocalSubscriptions();
  }
  async #install(entry: SourceEntry): Promise<void> {
    const resources = new HostedAgentSourceResources();
    const peerWorkspaces = new Map<string, HostedAgentPeerWorkspace>();
    const mcps = new Map<string, HostedAgentSourceMcp>(), mcpKey = (context: AdapterContext) => JSON.stringify([context.sessionId, context.generation, context.backendInstanceGeneration]);
    const workspaceRetirements = new WeakMap<AdapterContext, WorkspaceRetirement>();
    const snapshot = await this.#options.registry.add({ instanceId: entry.id, adapterKind: "hosted", displayName: entry.catalog.displayName,
      create: ({ generation }) => new HostedAgentSourceAdapter({ id: entry.id, source: entry.record.source, describe: () => this.#descriptor(entry),
        nativeHistory: entry.catalog.nativeAdapterKind !== ACP_ENGINE_KIND,
        ...(entry.catalog.nativeAdapterKind === "claude-agent-sdk-stdio" ? { nativeUserEntryIdForOperation: claudeNativeDerivationOperationId } : {}),
        ...(entry.record.received || entry.catalog.nativeAdapterKind !== ACP_ENGINE_KIND ? {} : { readEngineAccount: async (
          command: Extract<HostedNativeCommand, { kind: "engine_account_state" }>, requestSignal: AbortSignal
        ) => {
          const nativeGeneration = entry.catalog.instanceGeneration, signal = AbortSignal.any([requestSignal, AbortSignal.timeout(10_000)]);
          const runId = `account:${randomUUID()}`, captured = this.#capture(entry, runId);
          const assertCurrent = () => {
            signal.throwIfAborted(); captured.assertCurrent();
            if (this.#closed || !entry.available || this.#entries.get(entry.id) !== entry || entry.record.received || !entry.record.remoteControlEnabled
              || entry.catalog.nativeAdapterKind !== ACP_ENGINE_KIND || entry.catalog.instanceGeneration !== nativeGeneration
              || this.#options.store.getBackend(entry.id).descriptor.instanceGeneration !== generation
              || !entry.catalog.providers.some(provider => provider.providerId === command.providerId && provider.connected && provider.remoteInvocationEnabled
                && provider.models.some(model => model.key?.modelId === command.modelId))) throw new Error("The paired engine account route changed.");
          };
          assertCurrent();
          const result = await captured.client.call(runId, randomUUID(), command, signal);
          assertCurrent(); return result;
        } }),
        ...(entry.record.received ? {} : { readAccountUsage: (providerId, signal) => this.#readAccountUsage(entry, generation, providerId, signal) }),
        ...(entry.catalog.nativeAdapterKind !== "claude-agent-sdk-stdio" ? {} : { readWorkflowProgress: async (
          command: Extract<HostedNativeCommand, { kind: "workflow_progress" }>, input: BackgroundWorkflowReadInput
        ): Promise<BackgroundTaskOutputResult> => {
          const nativeGeneration = Number(entry.catalog.instanceGeneration), owner = new AbortController();
          const signal = AbortSignal.any([owner.signal, AbortSignal.timeout(10_000), ...(input.signal ? [input.signal] : [])]);
          const assertCurrent = (): void => {
            signal.throwIfAborted(); input.assertCurrent();
            if (this.#closed || !entry.available || !entry.record.remoteControlEnabled || this.#entries.get(entry.id) !== entry
              || this.#options.store.getBackend(entry.id).descriptor.instanceGeneration !== generation
              || entry.catalog.nativeAdapterKind !== "claude-agent-sdk-stdio" || Number(entry.catalog.instanceGeneration) !== nativeGeneration) throw new Error("The workflow Source route changed.");
          };
          assertCurrent();
          const remote = input.target.remoteWorkspace;
          if (remote?.kind === "ssh") throw new Error("SSH workflow history is unavailable.");
          const peer = remote ? await (this.#options.remoteExecution ?? missingPeerWorkspace()).workspace(remote) : undefined;
          assertCurrent(); peer?.assertCurrent(); peer?.assertFilesCurrent();
          const id = randomUUID(), captured = this.#capture(entry, `workflow:${id}`);
          const guard = (): void => { assertCurrent(); captured.assertCurrent(); peer?.assertCurrent(); peer?.assertFilesCurrent(); }; guard();
          const timer = setInterval(() => { try { guard(); } catch (error) { owner.abort(error); } }, 100); timer.unref();
          try {
            const response = decodeHostedWorkflowProgress(await captured.client.call(`workflow:${id}`, id, command, signal)); guard();
            if (response.output.status !== "available") return response.output;
            const workspace = new ExecutorWorkspace({ workingDir: input.target.workspaceRoot,
              aliases: [{ from: response.virtualRoot, to: input.target.workspaceRoot }],
              ...(peer ? { remote: { pathStyle: peer.pathStyle, home: input.target.workspaceRoot, temporary: input.target.workspaceRoot } } : {}) });
            workspace.setVirtualRoot(response.virtualRoot);
            const projection = new HostedAgentProjection(workspace, { sessionId: input.sessionId, target: input.target }, () => input.bindings[0]!);
            const output = boundHostedWorkflowProgress(projection.value(response.output), input.maximumBytes); guard(); return output;
          } finally { clearInterval(timer); owner.abort(); }
        } }),
        manageDerivation: async (command, signal) => {
          const captured = this.#capture(entry, `derivation:${command.nativeSessionId}`); captured.assertCurrent();
          await captured.client.call(`derivation:${command.nativeSessionId}`, randomUUID(), command, signal); captured.assertCurrent();
        },
        connectionPool: this.#connectionPool(entry), isCapacityError: error => {
          const failure = ConnectError.from(error);
          return failure.code === Code.ResourceExhausted && ["device", "total"].includes(failure.metadata.get("x-joko-native-capacity") ?? "");
        },
        inferNativeText: async input => {
          const nativeGeneration = Number(entry.catalog.instanceGeneration), providerId = input.providerId, modelId = input.modelId;
          const assertCurrent = () => {
            input.signal.throwIfAborted(); input.assertCurrent();
            const backend = this.#options.store.getBackend(entry.id).descriptor;
            if (this.#closed || !entry.available || !entry.record.remoteControlEnabled || input.backendInstanceGeneration !== generation
              || backend.instanceGeneration !== generation || Number(entry.catalog.instanceGeneration) !== nativeGeneration || !providerId || !modelId
              || !entry.catalog.providers.some(provider => provider.providerId === providerId && provider.connected && provider.remoteInvocationEnabled
                && provider.models.some(model => model.key?.modelId === modelId))) throw new Error("The isolated Source inference route changed.");
            input.assertModelAllowed(providerId, modelId);
          };
          assertCurrent();
          const captured = this.#capture(entry, randomUUID()); captured.assertCurrent();
          const requestId = randomUUID(), images = nativeTextInferenceImages(input);
          const owner = new AbortController(), signal = AbortSignal.any([owner.signal, input.signal]);
          const timer = setInterval(() => { try { assertCurrent(); captured.assertCurrent(); } catch (error) { owner.abort(error); } }, 100); timer.unref();
          try {
            // A paired Source continues to enforce its own v1 per-request deadline.
            const timeoutMs = input.purpose === "memory_tidy" ? Math.min(input.timeoutMs, NATIVE_TEXT_INFERENCE_STANDARD_MAX_TIMEOUT_MS) : input.timeoutMs;
            const client = sharedModelSource(captured.client);
            const result = await client.infer({ requestId, backendId: entry.record.source.backendId,
              backendInstanceGeneration: nativeGeneration, providerId: providerId!, modelId: modelId!, system: input.system, user: input.user, timeoutMs,
              ...(input.maxTokens === undefined ? {} : { maxTokens: input.maxTokens }),
              ...(images.length ? { images: images.map(image => ({ data: Buffer.from(image.data).toString("base64"), mimeType: image.mimeType })) } : {}) }, signal);
            assertCurrent(); captured.assertCurrent(); return result;
          } finally { clearInterval(timer); owner.abort(); }
        },
        onRuntimeUnavailable: context => this.#options.host.invalidateRuntime({ backendId: entry.id, backendInstanceGeneration: generation,
          sessionId: context.sessionId, generation: context.generation }),
        readPolicy: context => {
          const policy = this.#options.readPolicy(context), session = this.#session(context.sessionId);
          return { permissionMode: policy.permissionMode, fastMode: session?.fastMode ?? false, ...(session?.effort === undefined ? {} : { effort: session.effort }) };
        }, assertContext: context => this.#assertContext(context),
        ...(this.#options.remoteExecution ? { validateRemoteTarget: async (target: import("@joko/core").TargetDescriptor) => {
          if (target.remoteWorkspace?.kind !== "device_peer") throw new Error("This Source requires an authorized Device project.");
          const authority = await this.#options.remoteExecution!.workspace(target.remoteWorkspace); authority.assertCurrent();
          const canonical = await authority.files.realpath(target.workspaceRoot); authority.assertCurrent();
          const same = authority.pathStyle === "win32" ? canonical.toLowerCase() === target.workspaceRoot.toLowerCase() : canonical === target.workspaceRoot;
          const bound = authority.pathStyle === "win32" ? target.remoteWorkspace.workspaceRoot.toLowerCase() === target.workspaceRoot.toLowerCase() : target.remoteWorkspace.workspaceRoot === target.workspaceRoot;
          if (!same || !bound || (await authority.files.stat(canonical)).kind !== "directory") throw new Error("The Source Device workspace changed."); authority.assertCurrent();
        } } : {}),
        releaseWorkspace: context => {
          let retirement = workspaceRetirements.get(context);
          if (retirement === undefined) {
            const key = mcpKey(context);
            retirement = { mcp: mcps.get(key), peer: peerWorkspaces.get(key) };
            workspaceRetirements.set(context, retirement);
            mcps.delete(key);
            peerWorkspaces.delete(key);
          }
          const owner = retirement;
          return owner.flight ??= (async () => {
            const [mcp, peer] = await Promise.allSettled([owner.mcp?.close(), (async () => {
              if (!owner.peer) return;
              try { await owner.peer.dispose(); }
              catch (error) {
                if (!this.#options.remoteExecution || !context.target.remoteWorkspace) throw error;
                const fresh = await this.#options.remoteExecution.workspace(context.target.remoteWorkspace);
                await owner.peer.dispose(fresh);
              }
            })()]);
            if (mcp.status === "fulfilled") delete owner.mcp;
            if (peer.status === "fulfilled") delete owner.peer;
            const local = await Promise.allSettled([this.#attachments?.release(context), resources.release(context)]);
            const failures = [mcp, peer, ...local].flatMap(result => result.status === "rejected" ? [result.reason] : []);
            if (failures.length > 0) throw new AggregateError(failures, "The original hosted workspace cleanup could not be confirmed.");
            workspaceRetirements.delete(context);
          })().finally(() => { delete owner.flight; });
        },
        deleteWorkspace: async context => {
          this.#assertContext(context);
          for (const key of this.#sessionCredentialConsents) {
            if (key.startsWith(`${entry.id}\0${context.sessionId}\0`)) this.#sessionCredentialConsents.delete(key);
          }
          await this.#attachments?.forget(context.sessionId);
        },
        prepareInput: (input, context, shadow) => {
          this.#assertContext(context);
          const session = this.#options.store.getSession(context.sessionId).descriptor, target = this.#options.store.getTarget(context.target.id);
          const metadata = target.metadata, value = metadata !== null && typeof metadata === "object" && !Array.isArray(metadata) && "workspaceId" in metadata ? metadata.workspaceId : undefined;
          const workspaceId = readWorkerWorkspaceBinding(this.#options.store, session.id)?.workspaceId ?? session.worktree?.workspaceId
            ?? (typeof value === "string" && value ? value : target.descriptor.id);
          return prepareSourceWorkspaceInput(input, context, { shadow, workspaceId, resources, assertCurrent: () => this.#assertContext(context),
            ...(peerWorkspaces.get(mcpKey(context)) ? { capturePath: (reference: string, directory: boolean, stageFile: boolean) => peerWorkspaces.get(mcpKey(context))!.captureInput(reference, directory, shadow,
              join(this.#options.temporaryRoot, "peer-inputs", createHash("sha256").update(JSON.stringify([context.sessionId, context.generation])).digest("hex")), stageFile) } : {}),
            ...(this.#attachments ? { attachments: this.#attachments.begin(context, shadow) } : {}) });
        },
        ...(this.#options.resolveTextResources === undefined && this.#options.resolveNativeSkills === undefined ? {} : {
          resources: context => resources.resources(context),
          commands: context => resources.commands(context)
        }),
        takeGroupSwitch: context => this.#groupSwitch?.takeForOpen(context.sessionId, entry.id),
        takeNewGroupRound: context => this.#groupSwitch?.takeNewRound(context.sessionId) === true,
        isGroupMember: context => {
          if (entry.record.received) return false;
          if (this.#preparedGroupMembers.has(context.sessionId)) return this.#preparedGroupMembers.get(context.sessionId) === entry.id;
          const binding = this.#groupStore?.binding(context.sessionId);
          const member = binding && this.#groupStore?.snapshot(binding.group).config?.members.find(member => member.key === binding.memberKey);
          return binding !== undefined && binding.backendId === entry.id && member !== undefined && member.nodeId === entry.catalog.nodeId && member.nativeBackendId === entry.record.source.backendId
            && member.providerId === binding.providerId;
        },
        workspace: async context => {
          this.#assertContext(context);
          const peer = context.target.remoteWorkspace ? peerWorkspaces.get(mcpKey(context)) ?? await captureHostedAgentPeerWorkspace(context, this.#options.remoteExecution ?? missingPeerWorkspace(), () => this.#assertContext(context)) : undefined;
          if (peer) peerWorkspaces.set(mcpKey(context), peer);
          await this.#attachments?.capture(context);
          const nativeKind = entry.catalog.nativeAdapterKind;
          let isGitRepository = false;
          try { isGitRepository = peer ? (await peer.process("git", ["rev-parse", "--is-inside-work-tree"], context.target.workspaceRoot, context.signal, 5)).output.toString("utf8").trim() === "true" : (await runFile("git", ["rev-parse", "--is-inside-work-tree"], {
            cwd: context.target.workspaceRoot, signal: context.signal, timeout: 5000, windowsHide: true, maxBuffer: 1024
          })).stdout.trim() === "true"; } catch { context.signal.throwIfAborted(); }
          const skills = this.#options.resolveNativeSkills ? await resources.captureSkills(context,
            await this.#options.resolveNativeSkills(context, context.signal, nativeKind), await this.#options.resolveNativeSkillPolicy?.(context)) : [];
          const textResources = await this.#options.resolveTextResources?.(context, nativeKind) ?? [];
          const skillIds = new Set(skills.map(skill => skill.id));
          const projectFiles = [...(peer ? await snapshotPeerSourceProject(context, peer, nativeKind, this.#options.resourceAllowed) : await snapshotSourceProjectFiles(context, { assertCurrent: () => this.#assertContext(context),
            ...(this.#options.resourceAllowed === undefined ? {} : { resourceAllowed: this.#options.resourceAllowed }) })),
            ...resources.capture(context, [...skills, ...textResources.filter(seed => !skillIds.has(seed.id))])];
          const contextFiles = peer ? projectFiles : await snapshotSourceInstructions(context, { files: projectFiles,
            nativeKind, assertCurrent: () => this.#assertContext(context),
            ...(this.#options.resourceAllowed === undefined ? {} : { resourceAllowed: this.#options.resourceAllowed }) });
          const mcpEnabled = this.#options.mcpRouter !== undefined && entry.catalog.capabilities.some(capability => capability.name === "tool.mcp" && capability.support === contract.CapabilitySupport.SUPPORTED);
          if (mcpEnabled) {
            const key = mcpKey(context); await mcps.get(key)?.close();
            mcps.set(key, new HostedAgentSourceMcp({ router: this.#options.mcpRouter!, store: this.#options.store, context, assertCurrent: () => this.#assertContext(context),
              includeToolPolicy: policyId => this.#options.includeToolPolicy?.(context, policyId) ?? true }));
          }
          const memoryInstructions = mcpEnabled ? this.#options.resolveMemoryPrompt?.(context) : undefined;
          this.#assertContext(context);
          return { platform: peer?.platform ?? process.platform as "win32" | "linux" | "darwin", shell: "bash", isGitRepository, contextFiles,
            subagentsEnabled: this.#options.includeToolPolicy?.(context, COLLABORATION_TOOL_POLICY_ID) ?? true,
            ...(mcpEnabled ? { mcpEnabled: true as const } : {}), ...(memoryInstructions ? { memoryInstructions } : {}),
            additionalDirectoryIds: this.#options.readPolicy(context).approvedRoots.map(hostedDirectoryId),
            ...(context.appendSystemPrompt === undefined ? {} : { personalInstructions: context.appendSystemPrompt }) };
        },
        capture: async (runId, context) => {
          this.#assertContext(context); const captured = this.#capture(entry, runId), pool = captured.pool;
          const peer = context.target.remoteWorkspace ? await captureHostedAgentPeerWorkspace(context, this.#options.remoteExecution ?? missingPeerWorkspace(), () => this.#assertContext(context)) : undefined;
          if (peer) peerWorkspaces.set(mcpKey(context), peer);
          const codexExecutable = peer ? "codex" : await this.#options.resolveCodexExecutable?.(); this.#assertContext(context); pool.assertCurrent();
          const received = entry.record.received;
          const sharing = received ? this.#options.sharing : undefined;
          const consentKey = `${entry.id}\0${context.sessionId}\0${context.generation}`;
          const receivedMeta = received && sharing
            ? sharing.listReceived().find(row => row.joinId === received.joinId)
            : undefined;
          const credentialConsent = {
            hasForSession: () => this.#sessionCredentialConsents.has(consentKey),
            allowForSession: async () => {
              this.#assertContext(context);
              pool.assertCurrent();
              this.#sessionCredentialConsents.add(consentKey);
            },
            ...(received && sharing?.isTrustedForCredentials && sharing.trustForCredentials ? {
              trustShare: {
                ownerName: receivedMeta?.ownerName || entry.record.deviceName,
                providerName: receivedMeta?.displayName || received.providerId,
                isTrusted: () => sharing.isTrustedForCredentials!(received),
                persistTrust: async (signal: AbortSignal) => {
                  this.#assertContext(context);
                  pool.assertCurrent();
                  await sharing.trustForCredentials!(received, signal);
                  this.#assertContext(context);
                  pool.assertCurrent();
                }
              }
            } : {})
          };
          return { client: sharedModelSource(pool.client), assertCurrent: pool.assertCurrent, close: captured.close,
            createController: input => createHostedAgentSourceController({ ...input, poller: pool.poller, temporaryRoot: this.#options.temporaryRoot,
              allowClaudeBackgroundCommand: entry.catalog.nativeAdapterKind === "claude-agent-sdk-stdio",
              // Ordinary inputs and resources can append aliases between turns.
              // Allocate Pi's local PATH aliases before those variable mounts.
              seedSearchPathsBeforeInputAliases: entry.catalog.nativeAdapterKind === "pi",
              ...(peer ? { remote: peer } : {}),
              ...(mcps.get(mcpKey(input.context)) ? { mcp: mcps.get(mcpKey(input.context))! } : {}),
              credentialConsent,
              readPolicy: sourceContext => {
                const policy = this.#options.readPolicy(sourceContext), authority = resources.authority(sourceContext, input.shadow), attachments = this.#attachments?.authority(sourceContext, input.shadow);
                const roots = [...authority.approvedRoots, ...(attachments?.files.map((file, index) => ({ id: `input:${index}`, path: file.path, access: "read_only" as const })) ?? [])];
                const shareTrusted = received !== undefined && sharing?.isTrustedForCredentials?.(received) === true;
                return { ...policy, confirmCredentials: policy.confirmCredentials && !shareTrusted,
                  revision: JSON.stringify([policy.revision, authority.revision, attachments?.revision]), approvedRoots: [...policy.approvedRoots,
                  ...roots.map(root => peer ? { ...root, path: peer.mountPath(root.path, () => { resources.authority(sourceContext, input.shadow); this.#attachments?.authority(sourceContext, input.shadow); }) } : root)] };
              }, aliases: sourceContext => { const aliases = [...resources.authority(sourceContext, input.shadow).aliases, ...(this.#attachments?.authority(sourceContext, input.shadow).aliases ?? [])];
                return peer ? peer.projectAliases(aliases, () => { resources.authority(sourceContext, input.shadow); this.#attachments?.authority(sourceContext, input.shadow); }) : aliases; },
              ...(this.#attachments ? { inputFiles: (sourceContext: AdapterContext) => { const files = this.#attachments!.authority(sourceContext, input.shadow).files; return peer ? peer.projectInputs(files) : files; } } : {}),
              assertContext: sourceContext => this.#assertContext(sourceContext), assertCurrent: pool.assertCurrent,
              ...(this.#options.reviewTool === undefined ? {} : { reviewTool: this.#options.reviewTool }),
              onGroupSwitch: offer => { this.#assertContext(context); pool.assertCurrent(); this.#groupSwitch?.offer(context.sessionId, entry.id, context.generation, offer); },
              ...(codexExecutable === undefined ? {} : { codexExecutable }),
              readBlob: blob => this.#options.readBlob(blob),
              ...(this.#options.resolveProxy === undefined ? {} : { resolveProxy: this.#options.resolveProxy }),
              ...(this.#options.environmentProxyForTarget === undefined ? {} : { environmentProxyForTarget: this.#options.environmentProxyForTarget }),
              ...(this.#options.commandConcurrencyGate === undefined ? {} : { commandConcurrencyGate: this.#options.commandConcurrencyGate }) }) };
        } }) });
    const adapter = this.#options.registry.adapter(entry.id); if (!adapter || snapshot.state !== "available") throw new Error("The native source Adapter could not be installed.");
    this.#options.host.installBackendInstance(adapter, snapshot.descriptor);
  }
  #pool(source: Pick<HostedAgentDeviceSource, "controllerDeviceId" | "targetDeviceId">): Pool {
    const authority = this.#options.peers.captureBinding(source.controllerDeviceId, source.targetDeviceId, ["native_agents"]);
    const key = JSON.stringify([source.controllerDeviceId, source.targetDeviceId]);
    const identity = authority.identity;
    const generation = JSON.stringify([identity.relationId, identity.relationRevision.toString(), identity.targetDeviceRevision.toString(), identity.routeGeneration]);
    return this.#replacePool(key, generation, () => {
      const assertCurrent = () => { if (this.#closed) throw new Error("Native sources are closed."); authority.assertCurrent(["native_agents"]); };
      const client = new HostedAgentConnectClient(createClient(contract.HostedAgentService, createHostedAgentPeerTransport({ owner: this.#options.peers, authority })), assertCurrent);
      return { client, assertCurrent, poller: new HostedAgentPoller(client, this.#options.readHostWake) };
    });
  }
  #replacePool(key: string, generation: string, create: () => Pool): Pool {
    if (this.#closed) throw new Error("Native sources are closed.");
    const previous = this.#pools.get(key);
    if (previous?.generation === generation) { previous.pool.assertCurrent(); return previous.pool; }
    const pool = create();
    pool.assertCurrent();
    this.#pools.set(key, { generation, pool });
    if (previous !== undefined) {
      const retiring = previous.pool.poller.close().catch(() => undefined).finally(() => { this.#retiringPollers.delete(retiring); });
      this.#retiringPollers.add(retiring);
    }
    return pool;
  }
  #connectionPool(entry: SourceEntry): HostedAgentConnectionPool {
    const key = entry.catalog.nodeId || JSON.stringify([entry.record.source.controllerDeviceId, entry.record.source.targetDeviceId]);
    const prior = this.#connectionPools.get(key); if (prior) return prior;
    const pool = new HostedAgentConnectionPool({ idleMinutes: () => new HostedAgentSettings(this.#options.store).idleReleaseMinutes(),
      maxRuns: () => {
        const capacities = [...this.#entries.values()].filter(row => (row.catalog.nodeId || JSON.stringify([row.record.source.controllerDeviceId, row.record.source.targetDeviceId])) === key)
          .map(row => row.catalog.maxRuns).filter(value => value > 0);
        return capacities.length ? Math.min(...capacities) : 0;
      } });
    this.#connectionPools.set(key, pool); return pool;
  }
  #capture(entry: SourceEntry, runId: string): { readonly pool: Pool; readonly client: HostedAgentConnectClient; readonly assertCurrent: () => void; readonly close: (signal?: AbortSignal) => Promise<void> } {
    if (this.#discoveryClosed) throw new Error("Native Sources are shutting down.");
    const received = entry.record.received;
    if (received) {
      const sharing = this.#options.sharing; if (!sharing || !this.#options.sourceDeviceId) throw new Error("Provider share authority is unavailable.");
      sharing.assertReceived(received); const captured = sharing.captureNative(received, this.#options.sourceDeviceId);
      const key = JSON.stringify(["share", received.joinId, received.nativeBackendId, this.#options.sourceDeviceId]);
      const pool = this.#replacePool(key, String(received.generation), () => ({ client: captured.client, assertCurrent: captured.assertCurrent, poller: new HostedAgentPoller(captured.client, this.#options.readHostWake) }));
      return { pool, client: pool.client, assertCurrent: pool.assertCurrent, close: (signal = AbortSignal.timeout(15_000)) => captured.close(runId, signal) };
    }
    const pool = this.#pool(entry.record.source);
    const authority = this.#options.peers.captureBinding(entry.record.source.controllerDeviceId, entry.record.source.targetDeviceId, ["native_agents"]);
    const close = this.#options.peers.captureHostedAgentCleanup(authority, runId);
    return { pool, client: pool.client, assertCurrent: pool.assertCurrent, close: async (signal = AbortSignal.timeout(15_000)) => {
      try { await close(signal); }
      catch (error) {
        if (!(error instanceof DevicePeerAuthorityError) || error.code !== "route_unavailable") throw error;
        signal.throwIfAborted();
        const original = authority.identity;
        const restored = this.#options.peers.captureBinding(authority.controllerDeviceId, original.targetDeviceId, ["native_agents"],
          { relationId: original.relationId, relationRevision: original.relationRevision.toString() });
        if (restored.identity.routeGeneration === original.routeGeneration || restored.identity.targetDeviceRevision !== original.targetDeviceRevision) throw error;
        // The retiring peer closes its own native process. The restored route may only read that run's receipt.
        const client = new HostedAgentConnectClient(createClient(contract.HostedAgentService,
          createHostedAgentPeerTransport({ owner: this.#options.peers, authority: restored })), () => restored.assertCurrent(["native_agents"]));
        if (await client.call(runId, randomUUID(), { kind: "close_status" }, signal) !== true) throw error;
      }
    } };
  }
  #descriptor(entry: SourceEntry): BackendDescriptor {
    const native = new Map(entry.catalog.capabilities.map(fromProtoCapability).map(capability => [capability.key, capability]));
    const capabilities = new Map<string, Capability>(CAPABILITIES.map(key => {
      const capability = native.get(key);
      const allowed = FORWARDED.has(key) || key === contract.capabilityNames.providerAccountUsage
        && !entry.record.received && entry.available && entry.record.remoteControlEnabled;
      const supported = allowed && capability?.supported === true;
      if (!supported) return [key, { key, supported: false, reason: key === "session.fork" || key === "session.clone" ? "upstream_missing" : "not_implemented" }];
      return [key, key === "permission.modes" && !this.#options.reviewTool
        ? { ...capability!, options: (capability!.options ?? []).filter(mode => mode !== "auto") } : capability!];
    }));
    capabilities.set("model.remote_execution", { key: "model.remote_execution", supported: true });
    if ((this.#options.resolveTextResources || this.#options.resolveNativeSkills) && native.get("input.text")?.supported) {
      capabilities.set("runtime.resources", { key: "runtime.resources", supported: true, options: ["skill", "prompt"] });
      capabilities.set("input.mention", { key: "input.mention", supported: true, options: ["resource"] });
    }
    if (native.get("input.text")?.supported && native.get("workspace.files")?.supported) {
      capabilities.set("input.mention", { key: "input.mention", supported: true,
        options: [...(capabilities.get("input.mention")?.options ?? []), "workspace_file", "workspace_directory", "workspace_line_range"] });
      if (this.#attachments) {
        capabilities.set("input.file", { key: "input.file", supported: true });
        capabilities.set("input.mention", { key: "input.mention", supported: true, options: [...capabilities.get("input.mention")!.options!, "artifact"] });
      }
    }
    const authorized = this.#peerRelationAllowed(entry);
    const providers = authorized ? entry.catalog.providers : [];
    if (entry.record.received && authorized && entry.available && entry.record.remoteControlEnabled
      && native.get("model.working_context")?.supported && providers.some(provider =>
        provider.connected && provider.remoteInvocationEnabled && provider.models.some(model => model.available))) {
      capabilities.set("model.working_context", { key: "model.working_context", supported: true });
    }
    const hasModels = authorized && providers.some(provider => provider.connected && provider.remoteInvocationEnabled && provider.models.length > 0);
    if (this.#options.mcpRouter && native.get("tool.mcp")?.supported) {
      capabilities.set("tool.mcp", { key: "tool.mcp", supported: true });
      if (this.#options.resolveMemoryPrompt) capabilities.set("memory.curated", { key: "memory.curated", supported: true });
    }
    return { id: entry.id, adapterKind: "hosted", instanceGeneration: 0, displayName: `${entry.catalog.displayName} · ${entry.record.deviceName}`, version: entry.catalog.version,
      health: authorized && entry.available && entry.record.remoteControlEnabled && hasModels ? "healthy" : "unavailable", installationState: "installed", authenticationState: "not_required",
      capabilities, models: providers.flatMap(provider => provider.models.map(fromModel)), providers: providers.map(provider => ({ providerId: provider.providerId,
        displayName: `${provider.displayName} · ${entry.catalog.displayName} · ${entry.record.deviceName}`, api: provider.models[0]?.api ?? "", authenticationState: provider.connected ? "not_required" : "signed_out", loginMethods: [],
        supportsLogin: false, supportsLogout: false, supportsRefresh: false, supportsModelRefresh: false,
        ...(["managed", "apiKey", "oauth", "subscription", "localKeyless", "customEndpoint"].includes(provider.accessKind) ? { accessKind: provider.accessKind as NonNullable<BackendDescriptor["providers"]>[number]["accessKind"] } : {}),
        ...(provider.accessProduct ? { accessProduct: provider.accessProduct } : {}) })), tools: [], diagnostics: [] };
  }
  #assertContext(context: AdapterContext): void {
    if (this.#closed) throw new Error("Native sources are closed."); context.signal.throwIfAborted();
    let guard = this.#contextGuards.get(context);
    if (!guard) {
      const targetRevision = this.#options.store.getTarget(context.target.id).revision;
      const generation = this.#options.store.getBackend(context.target.backendId).descriptor.instanceGeneration;
      const nativeKind = this.#entries.get(context.target.backendId)?.catalog.nativeAdapterKind;
      const session = this.#session(context.sessionId);
      const handoffs = new SessionRuntimeHandoffStore(this.#options.store);
      const admitsHandoff = () => handoffs.admitsTarget({ sessionId: context.sessionId, targetId: context.target.id,
        backendId: context.target.backendId, generation: context.generation, backendInstanceGeneration: context.backendInstanceGeneration ?? -1,
        workspaceRoot: context.target.workspaceRoot, ...(context.operationId === undefined ? {} : { operationId: context.operationId }) });
      const workspace = session?.backendId === context.target.backendId && session.binding.generation === context.generation
        ? this.#options.host.captureToolWorkspace({ sessionId: context.sessionId, targetId: context.target.id, generation: context.generation }) : undefined;
      guard = () => {
        const backend = this.#options.store.getBackend(context.target.backendId).descriptor, target = this.#options.store.getTarget(context.target.id);
        const current = this.#session(context.sessionId);
        if (backend.instanceGeneration !== generation || context.backendInstanceGeneration !== undefined && context.backendInstanceGeneration !== generation
          || this.#entries.get(context.target.backendId)?.catalog.nativeAdapterKind !== nativeKind
          || target.revision !== targetRevision || !target.descriptor.trusted
          || current !== undefined && (current.deletedAt !== undefined || current.archived
            || (current.backendId !== context.target.backendId || current.binding.generation !== context.generation || current.targetId !== context.target.id) && !admitsHandoff())
          || workspace !== undefined && (workspace.root !== context.target.workspaceRoot || workspace.remote !== (context.target.remoteWorkspace !== undefined))) throw new Error("The original Source task authority changed.");
        workspace?.assertCurrent();
      };
      this.#contextGuards.set(context, guard);
    }
    guard();
    const author = context.operationId === undefined ? undefined : new TaskShareStore(this.#options.store).getAuthorForOperation(context.operationId);
    if (author?.sessionId === context.sessionId) throw new JokoError({ code: "HOSTED_AGENT_TASK_GUEST_DENIED", message: "Shared-task guests cannot invoke a remote Agent source.",
      phase: "authorization", retryable: false, stateMayHaveChanged: false, recovery: "Use an owner-authorized local model for guest input." });
  }
  #session(id: string) {
    try { return this.#options.store.getSession(id).descriptor; }
    catch (error) { if (error instanceof NotFoundError && error.resource === "Session" && error.id === id) return undefined; throw error; }
  }
}
function sourceId(source: HostedAgentDeviceSource): string {
  return "hosted-" + createHash("sha256").update(JSON.stringify([source.controllerDeviceId, source.targetDeviceId, source.backendId])).digest("hex").slice(0, 32);
}
function missingPeerWorkspace(): never { throw new Error("The Source Device execution capability is unavailable."); }
function parseRecord(value: unknown): SourceRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("The saved native source is invalid.");
  const record = value as SourceRecord;
  if (record.format !== 1 || !record.source || typeof record.deviceName !== "string" || typeof record.remoteControlEnabled !== "boolean"
    || Object.keys(record).some(key => !["format", "source", "deviceName", "catalog", "remoteControlEnabled", "received"].includes(key))
    || Object.keys(record.source).some(key => !["controllerDeviceId", "targetDeviceId", "backendId"].includes(key))
    || ![record.source.controllerDeviceId, record.source.targetDeviceId, record.source.backendId].every(validIdentity)) throw new Error("The saved native source is invalid.");
  if (record.received && (Object.keys(record.received).some(key => !["joinId", "shareId", "memberId", "generation", "hostServerId", "nativeBackendId", "providerId"].includes(key))
    || ![record.received.joinId, record.received.shareId, record.received.memberId, record.received.hostServerId, record.received.nativeBackendId, record.received.providerId].every(validIdentity)
    || !Number.isSafeInteger(record.received.generation) || record.received.generation < 1)) throw new Error("The saved shared native source is invalid.");
  return record;
}
function parseCatalog(json: JsonValue, backendId: string): contract.HostedAgentBackendCatalog {
  const catalog = fromJson(contract.HostedAgentBackendCatalogSchema, json);
  if (!validIdentity(backendId) || catalog.backendId !== backendId || !catalog.displayName || catalog.providers.length > 256
    || !Number.isSafeInteger(Number(catalog.instanceGeneration)) || catalog.instanceGeneration < 1n
    || new Set(catalog.providers.map(provider => provider.providerId)).size !== catalog.providers.length) throw new Error("The native source catalog is invalid.");
  let count = 0;
  for (const provider of catalog.providers) {
    if (!validIdentity(provider.providerId) || !provider.displayName) throw new Error("The native source Provider is invalid.");
    const models = new Set<string>();
    for (const model of provider.models) {
      if (++count > 4096 || model.backendId !== backendId || model.key?.providerId !== provider.providerId || !validIdentity(model.key.modelId)
        || models.has(model.key.modelId)) throw new Error("The native source model is invalid.");
      models.add(model.key.modelId); fromModel(model);
    }
  }
  return catalog;
}
function publicCatalog(catalog: contract.HostedAgentBackendCatalog, owned: boolean): contract.HostedAgentBackendCatalog {
  return { ...catalog, providers: catalog.providers.map(provider => ({ ...provider, subscriptionFingerprint: "",
    publicProviderFamily: owned && isPublicProviderFamily(provider.publicProviderFamily) ? provider.publicProviderFamily : "" })) };
}
function validIdentity(value: unknown): value is string { return typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\0\r\n]/u.test(value); }
function fromModel(model: contract.ModelDescriptor): ProviderModel {
  const number = (value: bigint) => { const result = Number(value); if (!Number.isSafeInteger(result) || result < 0) throw new Error("The native source model limits are invalid."); return result; };
  if (!model.key || !model.displayName || !model.api) throw new Error("The native source model is invalid.");
  const outputs = model.outputModalities.flatMap<"text" | "audio" | "image">(value =>
    value === contract.ModelOutputModality.TEXT ? ["text"] : value === contract.ModelOutputModality.AUDIO ? ["audio"]
      : value === contract.ModelOutputModality.IMAGE ? ["image"] : []);
  return { providerId: model.key.providerId, modelId: model.key.modelId, displayName: model.displayName, logicalId: model.logicalId || model.key.modelId,
    outputModalities: outputs,
    api: model.api, contextWindow: number(model.contextWindowTokens), maxOutputTokens: number(model.maximumOutputTokens),
    supportsImages: model.inputModalities.includes(contract.ModelInputModality.IMAGE), thinkingLevels: model.effortLevels.map(level => level.effortId),
    ...(model.defaultEffort === undefined ? {} : { defaultEffort: model.defaultEffort }), supportsFastMode: model.supportsFastMode,
    ...(model.defaultEffortUnknown ? { defaultEffortUnknown: true } : {}),
    supportsUltrafastMode: model.supportsUltrafastMode,
    ...(model.supportsTools === undefined ? {} : { supportsTools: model.supportsTools }),
    ...(model.description === undefined ? {} : { description: model.description }),
    ...(model.defaultVisible === undefined ? {} : { defaultVisible: model.defaultVisible }),
    ...(model.displayThinkingLevels.length ? { displayThinkingLevels: [...model.displayThinkingLevels] } : {}),
    ...(model.declaredModalities?.input === undefined ? {} : { declaredInputModalities: [...model.declaredModalities.input.values] }),
    ...(model.declaredModalities?.output === undefined ? {} : { declaredOutputModalities: [...model.declaredModalities.output.values] }),
    ...(model.declaredSupportsImages === undefined ? {} : { declaredSupportsImages: model.declaredSupportsImages }),
    ...(model.declaredSupportsFastMode === undefined ? {} : { declaredSupportsFastMode: model.declaredSupportsFastMode }),
    ...(model.declaredSupportsUltrafastMode === undefined ? {} : { declaredSupportsUltrafastMode: model.declaredSupportsUltrafastMode }),
    ...(model.referenceApi === undefined ? {} : { referenceApi: model.referenceApi }),
    ...(["matching", "compatibility", "unknown"].includes(model.protocolMode ?? "") ? { protocolMode: model.protocolMode as ProviderModel["protocolMode"] } : {}),
    ...(["declared", "estimated"].includes(model.contextWindowSource ?? "") ? { contextWindowSource: model.contextWindowSource as "declared" | "estimated" } : {}),
    ...(model.contextWindowSource === "estimated" ? { contextWindowDisplayOnly: true as const } : {}),
    ...(model.contextWindowMaxTokens === undefined ? {} : { contextWindowMax: number(model.contextWindowMaxTokens) }),
    ...(["declared", "estimated"].includes(model.maxOutputTokensSource ?? "") ? { maxOutputTokensSource: model.maxOutputTokensSource as "declared" | "estimated" } : {}),
    ...(model.priceSource === contract.ModelPriceSource.UNSPECIFIED ? {} : { pricing: {
      source: model.priceSource === contract.ModelPriceSource.PROVIDER_REFERENCE ? "providerReference" as const : "upstream" as const,
      currencyCode: model.currencyCode, ...(model.priceUpdatedAt === undefined ? {} : { updatedAt: fromProtoTimestamp(model.priceUpdatedAt)! }),
      ...(model.referenceTariffs === undefined ? {} : { tariffs: model.referenceTariffs.values.map(fromProtoModelReferenceTariff) }) } }),
    cost: fromProtoModelTokenPrices(model) };
}
import { readWorkerWorkspaceBinding } from "./collaboration-worker-workspace.js";
