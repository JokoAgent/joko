import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnection, createServer as createPortProbe, type Socket } from "node:net";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import type { BrowserContext, Page } from "playwright-core";
import { replaceEndpointTrust, type EndpointTransport } from "@joko/connection-transport/trust";
import { DeviceKind, type HandoffDriver } from "@joko/contracts";

import type { AdapterContext, BlobRef, PromptInput } from "@joko/core";
import {
  ArtifactMaintenance,
  ArtifactStore,
  BackendInstanceRegistry,
  BlobTransferCoordinator,
  ConnectionManager,
  CollaborationGoalManager,
  ContactManager,
  DevicePeerOwner,
  LanDiscoveryService,
  DurableWorkspaceRunCapture,
  HistoryMaintenance,
  HostedAgentSources,
  ModelFavoriteSettings,
  composeModelWorkingContext,
  cleanHistoryMaintenanceCopy,
  OperationalWorkspaceSnapshotRepository,
  OperationalArtifactRepository,
  ObjectiveManager,
  PartnerManager,
  ProviderGroupRuntime,
  DurableReviewEvidenceProvider,
  ReviewCoordinator,
  RemoteExecutionRouter,
  RemoteWorkspaceService,
  RuntimeGovernanceSettingsRepository,
  ScheduleCoordinator,
  type ScheduleCoordinatorOptions,
  ScheduleHookScriptInstaller,
  createScheduleHookScriptGenerator,
  SessionHost,
  availableBackendProviderIds,
  modelRoutingEnabled,
  withSessionReferenceCapability,
  SessionWorktreeCoordinator,
  WorkspaceChangeSetService,
  WorkspaceService,
  VoiceDictionarySyncRepository,
  VoiceDictionaryPeerManager,
  CredentialVault,
  CredentialManager,
  ServerAccessManager,
  ServerAccessMedia,
  createServerAccessRuntime,
  TaskSharingHome,
  createPublicServer,
  createLinkspanIngress,
  createLinkspanTcpIngress,
  isPrivateLanHost,
  isLoopbackHost,
  openLinkspanIdentity,
  type OrchestratorApplication,
  type BackendInstanceFactory,
  type OrchestratorConfig
} from "@joko/orchestrator";
import { DEVICE_TERMINAL_LIMITS, DeviceTerminalOwner, InputHandoffCoordinator, NativeInputHandoffHost,
  PartnerGroupAttachments, PartnerGroupManager, PartnerGroupSessionRuntime, PartnerGroupWorkspaces,
  MobilePushCoordinator, networkPushSource, PartnerNetworkHome, PartnerNetworkHost, PartnerNetworkRuntime, TaskArchiveManager } from "@joko/orchestrator/testing";
import { TerminalProvider } from "@joko/tool-terminal";
import { ContactStore, OperationalStore, PartnerGroupStore, PartnerNetworkStore, PartnerStore, VoiceDictionaryPeerStore } from "@joko/store";
import {
  FakeBackendAdapter,
  PI_LIKE_PROFILE,
  type FakeAdapterProfile
} from "@joko/testkit";

import { createE2eClients, type E2eClients, type PairedClient } from "./connect-clients.js";
import { conditionTimeoutMs, nativeRunTimeoutMs } from "./test-deadlines.js";

export type { E2eClients, PairedClient } from "./connect-clients.js";

type FixtureAuxiliaryServices = Pick<OrchestratorApplication,
  "auxiliaryText" | "subagentModels" | "runtimeGovernance" | "sessionNavigation" | "providers" | "providerAuth"
  | "refreshPiGeneration" | "mcpRouter" | "sshKeys" | "credentials" | "remoteHosts" | "browser"
  | "messageSearch" | "providerAccountBalance"
  | "computerAutomation" | "browserSettings" | "browserState" | "voiceInput" | "diagnosticsBundles" | "externalSessionImport">;

export interface FixtureOptions {
  readonly taskModelGroups?: boolean;
  readonly modelWorkingContext?: boolean;
  readonly serverAccess?: boolean;
  readonly tls?: OrchestratorConfig['tls'];
  readonly taskSharing?: boolean;
  readonly collaborationGoals?: boolean;
  readonly partnerGroups?: boolean;
  readonly serverId?: string;
  readonly rootDirectory?: string;
  readonly rootParent?: string;
  readonly webDirectory?: string;
  readonly corsOrigins?: readonly string[];
  /** Exercise the real private signaling backend, never a public cleartext route. */
  readonly webRtc?: boolean;
  /** Exercise CONNECT negotiation and the real process-owned raw Noise target. */
  readonly httpConnect?: boolean;
  readonly profiles?: readonly FakeAdapterProfile[];
  readonly createAdapter?: (profile: FakeAdapterProfile) => InstrumentedFakeAdapter;
  readonly backendFactories?: readonly BackendInstanceFactory[];
  readonly distinctBackendWorkspaceIds?: boolean;
  /** Existing user project or service-managed dialogue at the fixture root. */
  readonly initialWorkspaceKind?: "project" | "managed";
  readonly keepRoot?: boolean;
  readonly dictionaryPeerNodeId?: string;
  readonly dictionaryPeerMulticastPort?: number;
  /** Rebind the same public address for paired-client restart and offline-cache journeys. */
  readonly publicPort?: number;
  readonly observeIdentityTransport?: (effect: "linkspan_upgrade" | "server_info", status?: number) => void;
  /** Bind explicitly enabled private-LAN HTTP to one fixture-owned host interface. */
  readonly publicLanHost?: string;
  readonly terminals?: OrchestratorApplication["terminals"];
  readonly idleTaskArchive?: boolean;
  readonly deviceTerminals?: boolean;
  readonly mobilePush?: boolean;
  readonly inputHandoff?: true | { readonly driver: HandoffDriver; readonly hostPid: number };
  readonly observeDeviceTerminal?: (method: string, status?: number) => void;
  readonly codeHostProviders?: OrchestratorApplication["codeHostProviders"];
  readonly historyMaintenanceClock?: () => number;
  readonly scheduler?: Pick<ScheduleCoordinatorOptions, "now" | "heartbeatLeaseMs" | "pullRequestProviders">;
  readonly createAuxiliaryServices?: (
    store: OperationalStore,
    dataDirectory: string,
    artifacts: ArtifactStore,
    runtime: () => { workspaces: WorkspaceService; sessionHost: SessionHost }
  ) => Promise<FixtureAuxiliaryServices>;
  /** Only for factories whose Adapter construction requires the returned owners. */
  readonly createAuxiliaryServicesBeforeBackendProvision?: (
    store: OperationalStore,
    dataDirectory: string,
    artifacts: ArtifactStore
  ) => Promise<FixtureAuxiliaryServices>;
}

export class InstrumentedFakeAdapter extends FakeBackendAdapter {
  compactCalls = 0;
  compactOutcome: "compacted" | "noop" = "compacted";
  exportCalls = 0;
  abortCalls = 0;
  sendCalls: PromptInput[] = [];
  interactionDecisions: string[] = [];

  override async send(input: PromptInput, context: AdapterContext): Promise<void> {
    this.sendCalls.push(input);
    if (input.text === "[permission]") {
      const decision = await context.requestInteraction({
        id: `permission-${context.sessionId}-${randomUUID()}`,
        kind: "permission",
        title: "Allow a test write?",
        toolName: "write",
        summary: "Write the conformance fixture.",
        risk: "medium",
        choices: ["allow_once", "deny_once"]
      });
      this.interactionDecisions.push(
        decision.kind === "selected" ? decision.value : decision.kind === "confirmed" ? String(decision.confirmed) : "cancelled"
      );
    }
    await super.send(input, context);
  }

  override async compact(customInstructions: string | undefined, context: AdapterContext): Promise<"compacted" | "noop"> {
    this.compactCalls += 1;
    if (this.compactOutcome === "noop") {
      const compactionId = `e2e-compaction-${randomUUID()}`;
      await context.emit({ type: "compaction", compactionId, state: "started", reason: "fake" });
      await context.emit({ type: "compaction", compactionId, state: "no_op", reason: "fake" });
      return "noop";
    }
    return super.compact(customInstructions, context);
  }

  override async exportSession(context: AdapterContext): Promise<BlobRef> {
    this.exportCalls += 1;
    const sourcePath = join(context.target.workspaceRoot, `.joko-e2e-export-${randomUUID()}.html`);
    await writeFile(sourcePath, `<!doctype html><title>Joko export</title><main>${context.sessionId}</main>`, { mode: 0o600 });
    try {
      return await context.storeArtifact(sourcePath, {
        fileName: `session-${context.sessionId}.html`,
        mimeType: "text/html"
      });
    } finally {
      await rm(sourcePath, { force: true });
    }
  }

  override async abort(context: AdapterContext): Promise<void> {
    this.abortCalls += 1;
    await super.abort(context);
  }
}

class RecordingConnectionManager extends ConnectionManager {
  readonly pairingCodes = new Map<string, string>();

  constructor(store: OperationalStore) {
    super(store);
    this.onPairingIssued((challenge) => {
      this.pairingCodes.set(challenge.id, challenge.code);
    });
  }
}

export class PromptRecordingFakeAdapter extends InstrumentedFakeAdapter {
  override async send(input: PromptInput, context: AdapterContext): Promise<void> {
    await context.emit({ type: "message_complete", role: "user", blocks: [{ kind: "text", text: input.text }] });
    await super.send(input, context);
  }
}

export class OrchestratorE2eFixture {
  readonly rootDirectory: string;
  readonly workspaceDirectory: string;
  readonly databasePath: string;
  readonly baseUrl: string;
  readonly application: OrchestratorApplication;
  readonly adapters: ReadonlyMap<string, InstrumentedFakeAdapter>;
  readonly targets: ReadonlyMap<string, string>;
  readonly anonymous: E2eClients;
  readonly #server: Awaited<ReturnType<typeof createPublicServer>>;
  readonly #publicRequests = new Set<IncomingMessage>();
  readonly #publicConnectionSuspensions: Set<(request: IncomingMessage) => boolean>;
  readonly #secureServer?: Awaited<ReturnType<typeof createPublicServer>>;
  readonly #webRtcRequests: { count: number; responses: { path: string; status: number }[] };
  readonly #linkspan: ReturnType<typeof createLinkspanIngress>;
  readonly #httpConnect?: Awaited<ReturnType<typeof createHttpConnectFixture>>;
  readonly #connections: RecordingConnectionManager;
  readonly #cleanupDelayMs: number;
  readonly #removeRootOnClose: boolean;
  #closed = false;

  private constructor(input: {
    rootDirectory: string;
    workspaceDirectory: string;
    databasePath: string;
    baseUrl: string;
    application: OrchestratorApplication;
    adapters: ReadonlyMap<string, InstrumentedFakeAdapter>;
    targets: ReadonlyMap<string, string>;
    server: Awaited<ReturnType<typeof createPublicServer>>;
    publicConnectionSuspensions: Set<(request: IncomingMessage) => boolean>;
    secureServer?: Awaited<ReturnType<typeof createPublicServer>>;
    webRtcRequests: { count: number; responses: { path: string; status: number }[] };
    linkspan: ReturnType<typeof createLinkspanIngress>;
    httpConnect?: Awaited<ReturnType<typeof createHttpConnectFixture>>;
    connections: RecordingConnectionManager;
    cleanupDelayMs: number;
    removeRootOnClose: boolean;
  }) {
    this.rootDirectory = input.rootDirectory;
    this.workspaceDirectory = input.workspaceDirectory;
    this.databasePath = input.databasePath;
    this.baseUrl = input.baseUrl;
    this.application = input.application;
    this.adapters = input.adapters;
    this.targets = input.targets;
    this.#server = input.server;
    this.#publicConnectionSuspensions = input.publicConnectionSuspensions;
    this.#server.server.on("request", (request, response) => {
      if (request.socket.destroyed) return;
      this.#publicRequests.add(request);
      response.once("close", () => { this.#publicRequests.delete(request); });
    });
    this.#secureServer = input.secureServer;
    this.#webRtcRequests = input.webRtcRequests;
    this.#linkspan = input.linkspan;
    this.#httpConnect = input.httpConnect;
    this.#connections = input.connections;
    this.#cleanupDelayMs = input.cleanupDelayMs;
    this.#removeRootOnClose = input.removeRootOnClose;
    this.anonymous = createE2eClients(input.baseUrl);
  }

  static async start(options: FixtureOptions = {}): Promise<OrchestratorE2eFixture> {
    if (options.webRtc && options.httpConnect) throw new Error("Select one fixture transport.");
    const publicHost = options.publicLanHost ?? "127.0.0.1";
    if (options.publicLanHost && (options.tls || !isPrivateLanHost(publicHost) || isLoopbackHost(publicHost))) {
      throw new Error("Private-LAN HTTP requires a non-loopback private interface.");
    }
    const publicPort = options.publicPort ?? (options.taskSharing || options.partnerGroups || options.tls || options.publicLanHost ? await freeFixturePort(publicHost) : 0);
    if (!Number.isInteger(publicPort) || publicPort < 0 || publicPort > 65_535) throw new Error("Invalid fixture public port.");
    const ownsRoot = options.rootDirectory === undefined;
    const requestedRoot = options.rootDirectory ?? await mkdtemp(join(options.rootParent ?? tmpdir(), "joko-e2e-"));
    const rootDirectory = process.env.GITHUB_ACTIONS === "true"
      ? await realpath(requestedRoot)
      : requestedRoot;
    const workspaceDirectory = join(rootDirectory, "workspace");
    const dataDirectory = join(rootDirectory, "data");
    const artifactDirectory = join(dataDirectory, "artifacts");
    const databasePath = join(dataDirectory, "orchestrator.db");
    await Promise.all([
      mkdir(workspaceDirectory, { recursive: true }),
      mkdir(artifactDirectory, { recursive: true }),
      mkdir(join(dataDirectory, "pi-agent-home"), { recursive: true })
    ]);
    await writeFile(join(workspaceDirectory, "README.md"), "# Joko e2e\n\nneedle from the service workspace\n", { flag: "a" });

    const profiles = (options.profiles ?? [PI_LIKE_PROFILE]).map((profile) => ({
      ...profile,
      streamDelayMs: profile.streamDelayMs ?? 10
    }));
    const adapters = new Map<string, InstrumentedFakeAdapter>();
    const store = new OperationalStore(databasePath);
    const backendInstances = new BackendInstanceRegistry(store, {
      projectDescriptor: withSessionReferenceCapability,
      onCandidateCleanupUnknown: ({ instanceId, generation }) => {
        store.appendDiagnostic({
          severity: "warning",
          component: "backend-instance",
          code: "BACKEND_CANDIDATE_CLEANUP_UNCONFIRMED",
          message: "An unpublished Backend instance candidate could not be fully cleaned up.",
          details: { backendId: instanceId, instanceGeneration: generation }
        });
      }
    });
    const artifactRepository = new OperationalArtifactRepository(store);
    const artifacts = new ArtifactStore({
      rootDirectory: artifactDirectory,
      repository: artifactRepository,
      ingestRoots: [workspaceDirectory]
    });
    await artifacts.initialize();
    const artifactMaintenance = new ArtifactMaintenance({
      store,
      rootDirectory: artifactDirectory
    });
    await artifactMaintenance.initialize();
    const blobTransfers = new BlobTransferCoordinator(artifacts);
    const factoryAuxiliaryServices = await options.createAuxiliaryServicesBeforeBackendProvision?.(
      store,
      dataDirectory,
      artifacts
    );
    const factories: readonly BackendInstanceFactory[] = [...profiles.map((profile) => ({
      instanceId: profile.id,
      adapterKind: "fake",
      displayName: profile.displayName,
      create: () => options.createAdapter?.(profile) ?? new InstrumentedFakeAdapter(profile)
    })), ...(options.backendFactories ?? [])];
    await backendInstances.provision(factories);
    const runtime = (): { workspaces: WorkspaceService; sessionHost: SessionHost } => ({ workspaces, sessionHost });
    const postProvisionAuxiliaryServices = await options.createAuxiliaryServices?.(store, dataDirectory, artifacts, runtime);
    const auxiliaryServices = factoryAuxiliaryServices === undefined
      ? postProvisionAuxiliaryServices
      : postProvisionAuxiliaryServices === undefined
        ? factoryAuxiliaryServices
        : { ...factoryAuxiliaryServices, ...postProvisionAuxiliaryServices };
    for (const adapter of backendInstances.availableAdapters()) {
      if (adapter instanceof InstrumentedFakeAdapter) adapters.set(adapter.id, adapter);
    }
    const connections = new RecordingConnectionManager(store);
    const devicePeers = new DevicePeerOwner({ store,
      localDesktopHostConnection: connection => connections.isLocalDesktopHostConnection(connection) });
    const remoteExecution = auxiliaryServices?.remoteHosts === undefined
      ? undefined
      : new RemoteExecutionRouter({ hosts: auxiliaryServices.remoteHosts, peers: devicePeers });
    const workspaces = new WorkspaceService(remoteExecution === undefined
      ? undefined
      : { remoteDelegate: new RemoteWorkspaceService(remoteExecution) });
    await workspaces.register({
      id: "workspace-main",
      root: workspaceDirectory,
      displayName: "Fixture workspace",
      trusted: true
    });
    const workspaceChanges = new WorkspaceChangeSetService({
      snapshotDirectory: join(dataDirectory, "workspace-snapshots"),
      repository: new OperationalWorkspaceSnapshotRepository(store),
      excludedRoots: [dataDirectory, artifactDirectory, join(dataDirectory, "pi-agent-home")]
    });
    await workspaceChanges.initialize();
    const sessionWorktrees = new SessionWorktreeCoordinator({
      store,
      workspaces,
      storageRoot: join(dataDirectory, "worktrees")
    });
    await sessionWorktrees.initialize();
    let objectives: ObjectiveManager | undefined;
    const nativeMemoryPending = new Map<string, number>();
    const sessionHost = new SessionHost(store, artifacts, backendInstances.availableAdapters(), {
      backendDescriptors: backendInstances.descriptors(),
      backendDescriptorsAlreadyPublished: true,
      workspaceCapture: new DurableWorkspaceRunCapture(store, workspaceChanges),
      worktrees: sessionWorktrees,
      backendDispatchBlocked: backendId => nativeMemoryPending.has(backendId),
      modelRoutingEnabled: (backendId, providerId, modelId) => modelRoutingEnabled(store, backendId, providerId, modelId),
      onUserInputAdmitted: (transactionStore, result) =>
        objectives?.onUserInputAdmitted(transactionStore, result),
      onObjectiveRunStopDispatched: (item) => objectives?.onRunStopDispatched(item),
      onServiceRunSettled: (input) => objectives?.onRunSettled(input),
      ...(auxiliaryServices?.providers === undefined ? {} : {
        sessionRuntimeFallbackContext: (backendId: string) => ({
          availableProviderIds: availableBackendProviderIds(
            store.getBackend(backendId).descriptor,
            auxiliaryServices.providers!.list(backendId)
          )
        })
      })
    });
    objectives = new ObjectiveManager({ store, sessionHost });
    const reviewCoordinator = new ReviewCoordinator({
      store,
      runtime: sessionHost,
      evidence: new DurableReviewEvidenceProvider({ store, workspaces, workspaceChanges, artifacts })
    });
    await reviewCoordinator.reconcileStartup();
    await sessionHost.initialize();
    const historyMaintenance = new HistoryMaintenance({
      store,
      now: options.historyMaintenanceClock,
      activeSessions: {
        prepare: (sessionIds, assertCurrent) => sessionHost.prepareHistoryMaintenanceBindings(sessionIds, assertCurrent),
        recover: (request) => sessionHost.recoverHistoryMaintenanceBinding(request),
        discard: (replacements) => sessionHost.discardHistoryMaintenanceBindings(replacements),
        finalize: (replacements) => sessionHost.finalizeHistoryMaintenanceBindings(replacements),
        release: (sessionIds) => sessionHost.releaseHistoryMaintenanceSessions(sessionIds)
      },
      externalRecords: workspaceChanges,
      workDatabase: async (input, controls) => cleanHistoryMaintenanceCopy(input, (phase, percent) => {
        controls?.signal?.throwIfAborted();
        controls?.onProgress?.(phase, percent);
      })
    });
    const targets = new Map<string, string>();
    for (const factory of factories) {
      const targetId = `target-${factory.instanceId}`;
      const workspaceId = options.distinctBackendWorkspaceIds === true ? targetId : "workspace-main";
      targets.set(factory.instanceId, targetId);
      if (options.distinctBackendWorkspaceIds === true) {
        await workspaces.register({
          id: workspaceId,
          root: workspaceDirectory,
          displayName: `${factory.displayName} workspace`,
          trusted: true
        });
      }
      await sessionHost.registerTarget({
        id: targetId,
        backendId: factory.instanceId,
        displayName: `${factory.displayName} target`,
        workspaceRoot: workspaceDirectory,
        managed: options.initialWorkspaceKind !== "project",
        trusted: true
      }, { workspaceId });
    }
    await objectives.initialize();
    await historyMaintenance.initialize();
    const scheduler = new ScheduleCoordinator(store, sessionHost, { tickMs: 25, ...options.scheduler });
    scheduler.start();
    const scheduleHookScripts = new ScheduleHookScriptInstaller(auxiliaryServices?.providers === undefined ? {} : {
      generate: createScheduleHookScriptGenerator(auxiliaryServices.providers, {
        store,
        adapters: () => backendInstances.availableAdapters()
      })
    });

    const config: OrchestratorConfig = {
      host: publicHost,
      port: 0,
      internalPort: 4317,
      publicOrigin: options.tls ? `https://${publicHost}:${publicPort}`
        : options.taskSharing || options.partnerGroups || options.publicLanHost ? `http://${publicHost}:${publicPort}` : `http://${publicHost}`,
      ...(options.tls ? { tls: options.tls } : {}),
      internalOrigin: "http://127.0.0.1:4317",
      dataDirectory,
      databasePath,
      allowInsecureLoopback: true,
      allowInsecureLan: options.publicLanHost !== undefined,
      lanDiscoveryEnabled: false,
      piExecutable: "pi",
      piAgentHome: join(dataDirectory, "pi-agent-home"),
      workspace: {
        id: "workspace-main",
        root: workspaceDirectory,
        displayName: "Fixture workspace",
        trusted: true
      },
      artifactDirectory,
      webDirectory: options.webDirectory ?? join(rootDirectory, "web-not-built"),
      corsOrigins: options.corsOrigins ?? []
    };
    connections.openPairingWindow();
    const serverId = options.serverId ?? options.dictionaryPeerNodeId ?? "orchestrator-e2e";
    const modelWorkingContext = options.modelWorkingContext && auxiliaryServices?.providers !== undefined
      ? composeModelWorkingContext({ store, providers: auxiliaryServices.providers, sessionHost,
        currentOwner: () => ({ ownerId: serverId, generation: 1 }) }) : undefined;
    const groupSources = options.taskModelGroups === true ? new HostedAgentSources({
      store, peers: devicePeers, registry: backendInstances, host: sessionHost,
      temporaryRoot: join(dataDirectory, "hosted-source-transfers"),
      readBlob: async (blob) => (await artifacts.readBlob(blob)).data,
      readPolicy: () => { throw new Error("Hosted execution is not enabled in this fixture."); }
    }) : undefined;
    const providerGroups = groupSources === undefined ? undefined : new ProviderGroupRuntime({
      store, registry: backendInstances, sources: groupSources, nodeId: serverId,
      nodeName: () => "Fixture node", sessions: sessionHost.providerGroupSessionPort(),
      ownerGeneration: () => serverId, activeTurns: (backendId, providerId) => sessionHost.activeProviderTurns(backendId, providerId),
      readAccountUsage: async () => undefined,
      assertRemoteAllowed: () => { throw new Error("Remote Provider use is not enabled in this fixture."); }
    });
    await groupSources?.initialize();
    if (providerGroups !== undefined) sessionHost.installProviderGroupRuntime(providerGroups);
    const lanDiscovery = new LanDiscoveryService({
      self: () => ({
        serverId,
        displayName: "Orchestrator E2E",
        origin: config.publicOrigin,
        version: "0.1.0",
        apiVersion: "joko.v1",
        pairingEnabled: connections.pairingEnabled,
        lastSeen: Date.now()
      })
    });
    const restartBackend = async (backendId: string): Promise<void> => {
      const previous = backendInstances.get(backendId);
      await sessionHost.replaceBackendInstance({
        backendId,
        expectedCurrentGeneration: previous.generation,
        perform: (hooks) => backendInstances.replace(backendId, {
          preparePrevious: ({ candidateAdapter, candidateGeneration }) =>
            hooks.preparePrevious(candidateAdapter, candidateGeneration),
          activateCurrent: ({ adapter }) => {
            hooks.activateCurrent();
            if (adapter instanceof InstrumentedFakeAdapter) adapters.set(backendId, adapter);
          },
          onPreviousCleanupFailure: ({ instanceId, generation }) => {
            store.appendDiagnostic({
              severity: "warning",
              component: "backend-instance",
              code: "BACKEND_PREVIOUS_INSTANCE_CLEANUP_FAILED",
              message: "A retired Backend instance could not be fully cleaned up after replacement.",
              details: { backendId: instanceId, instanceGeneration: generation }
            });
          }
        })
      });
    };
    const refreshBackendDescriptor = async (backendId: string): Promise<void> => {
      await backendInstances.refresh(backendId);
    };
    const projectBackendProviderAuthentication: OrchestratorApplication["projectBackendProviderAuthentication"] = (
      backendId,
      providerId,
      authenticationState
    ) => {
      backendInstances.projectProviderAuthentication(backendId, providerId, authenticationState);
    };
    const contactStore = new ContactStore(join(dataDirectory, "contacts.db"));
    const contacts = new ContactManager(contactStore);
    const voiceDictionary = new VoiceDictionarySyncRepository({ store });
    const dictionaryPeerStore = options.dictionaryPeerNodeId === undefined ? undefined : new VoiceDictionaryPeerStore(join(dataDirectory, "voice-dictionary-peers.db"));
    const voiceDictionaryPeers = dictionaryPeerStore === undefined ? undefined : new VoiceDictionaryPeerManager({
      store: dictionaryPeerStore, dictionary: voiceDictionary, nodeId: serverId, displayName: serverId,
      ...(options.dictionaryPeerMulticastPort === undefined ? {} : { multicastPort: options.dictionaryPeerMulticastPort }),
      vault: await CredentialVault.open(join(dataDirectory, "credentials", "master.key"))
    });
    await voiceDictionaryPeers?.initialize();
    const modelFavorites = new ModelFavoriteSettings(store);
    const partnerStore = new PartnerStore(join(dataDirectory, "partners.db"));
    const partners = new PartnerManager({
      store: partnerStore,
      operationalStore: store,
      sessionHost,
      workspaceService: workspaces,
      homesRoot: join(dataDirectory, "partner-homes")
    });
    const runtimeGovernance = options.collaborationGoals ? new RuntimeGovernanceSettingsRepository({ store }) : undefined;
    const collaborationGoals = runtimeGovernance === undefined ? undefined : new CollaborationGoalManager({
      store, sessionHost, readSettings: () => runtimeGovernance.collaboration()
    });
    await collaborationGoals?.initialize();
    const taskSharingHome = options.taskSharing ? new TaskSharingHome({ directory: join(dataDirectory, "task-sharing-home"),
      serverId, vault: await CredentialVault.open(join(dataDirectory, "credentials", "master.key")) }) : undefined;
    await taskSharingHome?.initialize();
    const serviceCleanups = new Set<() => void>();
    const deviceTerminals = options.deviceTerminals ? new DeviceTerminalOwner({
      store, connections, peers: devicePeers, home: rootDirectory,
      terminals: new TerminalProvider({ maximumTerminals: DEVICE_TERMINAL_LIMITS.maximumTerminals,
        maximumTerminalsPerSession: DEVICE_TERMINAL_LIMITS.maximumTerminalsPerSession,
        maximumSettledTerminals: DEVICE_TERMINAL_LIMITS.maximumTerminals, scrollbackLines: 1_000 }),
      registerCleanup: cleanup => { serviceCleanups.add(cleanup); }
    }) : undefined;
    const linkspanIdentity = await openLinkspanIdentity({ dataDirectory, serverId, store,
      vault: await CredentialVault.open(join(dataDirectory, "credentials", "master.key")) });
    const groupStore = options.partnerGroups ? new PartnerGroupStore(join(dataDirectory, "partner-groups.db")) : undefined;
    const groupRuntime = groupStore && new PartnerGroupSessionRuntime(groupStore, partnerStore, store, sessionHost, workspaces);
    const groupWorkspaces = groupRuntime && new PartnerGroupWorkspaces(store, dataDirectory);
    await groupWorkspaces?.initialize();
    const partnerGroups = groupStore && groupRuntime && groupWorkspaces && new PartnerGroupManager({ storage: groupStore,
      runtime: groupRuntime, work: groupWorkspaces, partners, attachments: new PartnerGroupAttachments(artifacts),
      changed: (groupId, change) => { groupStore.appendChange(groupId, change); },
      decidePlan: async () => null, notifyStep: async () => undefined });
    await partnerGroups?.start();
    let partnerNetwork: PartnerNetworkRuntime | undefined;
    if (options.partnerGroups) {
      const partner = (id: string) => {
        const profile = partners.getPartner(id);
        if (profile.lifecycle !== "active" || profile.initializationState !== "ready") throw new Error("This Partner is unavailable.");
        return { id: profile.id, name: profile.displayName, description: profile.description };
      };
      const laneStore = new PartnerGroupStore(join(dataDirectory, "partner-network-lanes.db"));
      const host = new PartnerNetworkHost({ storage: new PartnerNetworkStore(store), serverId, origin: config.publicOrigin,
        endpointPublicKey: linkspanIdentity.publicKey, mediaDirectory: join(dataDirectory, "partner-network-media"), partner, artifacts });
      const home = new PartnerNetworkHome({ store, directory: join(dataDirectory, "credentials", "partner-network"), serverId,
        vault: await CredentialVault.open(join(dataDirectory, "credentials", "master.key")), partner });
      await home.initialize();
      partnerNetwork = new PartnerNetworkRuntime({ host, home, profiles: partnerStore, store, laneStore,
        lanes: new PartnerGroupSessionRuntime(laneStore, partnerStore, store, sessionHost, workspaces),
        routes: { list: () => [], resolve: () => undefined }, adapters: () => backendInstances.availableAdapters(), artifacts });
      await partnerNetwork.start();
    }
    const serviceCredentials = options.serverAccess || options.inputHandoff ? auxiliaryServices?.credentials ?? new CredentialManager({
      vault: await CredentialVault.open(join(dataDirectory, 'credentials', 'master.key')), storagePath: join(dataDirectory, 'credentials', 'records.json') }) : undefined;
    if (serviceCredentials && !auxiliaryServices?.credentials) await serviceCredentials.initialize();
    const accessCredentials = options.serverAccess ? serviceCredentials : undefined;
    const source = options.inputHandoff;
    const nativeInputHandoff = source ? new NativeInputHandoffHost(connections) : undefined;
    const inputDisabled = (id: string) => !!partnerStore.getSessionLink(id) || !!store.findCollaborationWorkerBySession(id)
      || store.findSessionRuntimePolicy(id)?.policy === "review_read_only";
    const inputHandoff = nativeInputHandoff && serviceCredentials && new InputHandoffCoordinator({
      credentials: serviceCredentials, native: typeof source === "object" ? { createDriver: () => source } : nativeInputHandoff,
      isDisabledForSession: async sessionId => inputDisabled(sessionId),
      captureScope: identity => {
        const workspace = sessionHost.captureToolWorkspace(identity);
        const assertCurrent = () => {
          workspace.assertCurrent();
          if (workspace.remote || inputDisabled(identity.sessionId)) throw new Error("The original task cannot use input handoff.");
        };
        assertCurrent();
        return { ...identity, assertCurrent };
      },
      continueAgent: async (scope, requestId, metadata) => { sessionHost.enqueueInputHandoffCompletion(scope, requestId, metadata); },
      liveViewAvailable: () => !!nativeInputHandoff.currentDeviceId(),
      describeDevice: deviceId => {
        const device = store.getDevice(deviceId);
        return { name: device.name, platform: device.kind === "mobile" ? "mobile" : "desktop" };
      }
    });
    if (inputHandoff) {
      nativeInputHandoff.setLiveHandoffPort(inputHandoff);
      await inputHandoff.initialize();
    }
    const serverAccess = accessCredentials && new ServerAccessManager({ config, serverId, store, credentials: accessCredentials, connections });
    const serverAccessMedia = accessCredentials && new ServerAccessMedia({ config, serverId, store, credentials: accessCredentials,
      fallbackIce: { getConfiguration: async () => [] }, fetch, isLocalDesktopRoute: identity => devicePeers.isLocalDesktopRoute(identity) });
    const taskArchive = options.idleTaskArchive ? new TaskArchiveManager({
      store, host: sessionHost, activity: connections.taskActivity,
      hasTerminal: id => options.terminals?.hasActiveTerminals(id) ?? false,
      activePartner: id => partnerStore.getPartner(id).lifecycle === "active"
    }) : undefined;
    const mobilePush = options.mobilePush ? new MobilePushCoordinator({
      serverId, store, vault: await CredentialVault.open(join(dataDirectory, "credentials", "master.key")),
      network: networkPushSource(() => partnerNetwork?.options)
    }) : undefined;
    mobilePush?.start();
    const application: OrchestratorApplication = {
      ...(mobilePush && { mobilePush }),
      taskArchive,
      codeHostProviders: options.codeHostProviders,
      config,
      store,
      connections,
      devicePeers,
      ...(deviceTerminals === undefined ? {} : { deviceTerminals }),
      ...(remoteExecution === undefined ? {} : { remoteExecution }),
      serverId,
      linkspanIdentity,
      lanDiscovery,
      artifacts,
      artifactMaintenance,
      historyMaintenance,
      blobTransfers,
      artifactRepository,
      workspaces,
      workspaceChanges,
      sessionWorktrees,
      sessionHost,
      objectives,
      reviewCoordinator,
      scheduler,
      scheduleHookScripts,
      get adapters() {
        return backendInstances.availableAdapters();
      },
      restartBackend,
      refreshBackendDescriptor,
      projectBackendProviderAuthentication,
      holdSubagentSmartRoutingDispatch: () => undefined,
      refreshSubagentSmartRouting: restartBackend,
      holdNativeMemoryDispatch: backendId => {
        nativeMemoryPending.set(backendId, (nativeMemoryPending.get(backendId) ?? 0) + 1);
      },
      refreshNativeMemory: async backendId => {
        const token = nativeMemoryPending.get(backendId);
        if (token === undefined) return false;
        // This fixture owns explicit runtime transitions. A next_session
        // receipt stays held; only the real Application models idle replacement.
        const immediate = await sessionHost.invokeBackendAdapter(backendId, async adapter => {
          if (adapter.reconcileNativeMemory === undefined) throw new Error("The fixture native-memory owner is unavailable.");
          return await adapter.reconcileNativeMemory() === "immediate";
        });
        if (immediate && nativeMemoryPending.get(backendId) === token) {
          nativeMemoryPending.delete(backendId);
          sessionHost.wakeBackendQueues(backendId);
        }
        return nativeMemoryPending.has(backendId);
      },
      nativeMemoryRestartPending: backendId => nativeMemoryPending.has(backendId),
      modelFavorites,
      modelWorkingContext,
      ...(providerGroups === undefined ? {} : { providerGroups }),
      browserActivity: [],
      contacts,
      partners,
      ...(partnerGroups === undefined ? {} : { partnerGroups, partnerGroupRuntime: groupRuntime }),
      ...(partnerNetwork === undefined ? {} : { partnerNetwork }),
      ...(collaborationGoals === undefined ? {} : { collaborationGoals }),
      ...(taskSharingHome === undefined ? {} : { taskSharingHome }),
      registerServiceCleanup(cleanup) { serviceCleanups.add(cleanup); return () => serviceCleanups.delete(cleanup); },
      ...(options.terminals === undefined ? {} : { terminals: options.terminals }),
      ...auxiliaryServices,
      ...(serviceCredentials ? { credentials: serviceCredentials } : {}),
      ...(serverAccess ? { serverAccess, serverAccessMedia } : {}),
      ...(inputHandoff ? { inputHandoff, nativeInputHandoff } : {}),
      voiceDictionary,
      ...(voiceDictionaryPeers === undefined ? {} : { voiceDictionaryPeers }),
      async close() {
        const failures: unknown[] = [];
        const attempt = async (cleanup: () => unknown): Promise<void> => {
          try { await cleanup(); } catch (error) { failures.push(error); }
        };
        await attempt(() => auxiliaryServices?.computerAutomation?.stopMaintenance());
        await attempt(() => mobilePush?.close());
        await attempt(() => taskArchive?.close());
        for (const cleanup of serviceCleanups) await attempt(cleanup);
        await attempt(() => inputHandoff?.close());
        await attempt(() => nativeInputHandoff?.close());
        await attempt(() => deviceTerminals?.dispose());
        await attempt(() => serverAccess?.close());
        await attempt(() => taskSharingHome?.dispose());
        await attempt(() => collaborationGoals?.close());
        await attempt(() => auxiliaryServices?.externalSessionImport?.close());
        await attempt(() => scheduler.stop());
        await attempt(() => auxiliaryServices?.sessionNavigation?.dispose());
        await attempt(() => auxiliaryServices?.auxiliaryText?.dispose());
        await attempt(() => auxiliaryServices?.providerAuth?.beginShutdown());
        await attempt(() => auxiliaryServices?.messageSearch?.stop());
        // Keep native transports and remote dependencies alive until exact
        // current and retained process cleanup has settled.
        await attempt(() => options.terminals?.dispose());
        await attempt(() => artifactMaintenance.close());
        await attempt(() => historyMaintenance.close());
        await attempt(() => objectives?.close());
        await attempt(() => partnerGroups?.close());
        await attempt(() => partnerNetwork?.close());
        await attempt(() => sessionHost.dispose());
        await attempt(() => providerGroups?.close());
        await attempt(() => groupSources?.close());
        await attempt(() => backendInstances.disposeRetainedCleanups());
        await attempt(() => auxiliaryServices?.mcpRouter?.dispose());
        await attempt(() => auxiliaryServices?.remoteHosts?.close());
        await attempt(() => auxiliaryServices?.browser?.stop());
        await attempt(() => auxiliaryServices?.voiceInput?.close());
        await attempt(() => auxiliaryServices?.providerAuth?.close());
        await attempt(() => auxiliaryServices?.providerAccountBalance?.dispose());
        await attempt(() => lanDiscovery.stop());
        await attempt(() => auxiliaryServices?.sshKeys?.close());
        await attempt(() => contacts.close());
        await attempt(() => voiceDictionaryPeers?.close());
        await attempt(() => voiceDictionary.close());
        await attempt(() => dictionaryPeerStore?.close());
        await attempt(() => contactStore.close());
        await attempt(() => groupStore?.close());
        await attempt(() => partnerStore.close());
        await attempt(() => sessionWorktrees.dispose());
        await attempt(() => devicePeers.shutdown());
        await attempt(() => store.close());
        if (failures.length > 0) throw new AggregateError(failures, "The E2E application did not close cleanly.");
      }
    };
    const server = await createPublicServer(application);
    server.log.level = "silent";
    const publicConnectionSuspensions = new Set<(request: IncomingMessage) => boolean>();
    server.addHook("onRequest", (request, reply, done) => {
      for (const suspend of publicConnectionSuspensions) {
        if (!suspend(request.raw)) continue;
        reply.hijack();
        request.raw.socket.destroy();
        return;
      }
      done();
    });
    if (options.observeIdentityTransport) {
      const observe = options.observeIdentityTransport;
      server.server.on("upgrade", (request) => {
        if (request.url === "/_linkspan") observe("linkspan_upgrade");
      });
    }
    await server.listen({ host: publicHost, port: publicPort });
    const address = server.server.address();
    if (address === null || typeof address === "string") throw new Error("Fastify did not expose an ephemeral TCP port.");
    const baseUrl = `${options.tls ? 'https' : 'http'}://${publicHost}:${address.port}`;
    const secureServer = options.tls || options.webRtc || options.httpConnect ? await createPublicServer(application, { secureBridge: true }) : undefined;
    const webRtcRequests = { count: 0, responses: [] as { path: string; status: number }[] };
    secureServer?.addHook('onRequest', async request => { if (request.url === '/_linkspan/webrtc') webRtcRequests.count++; });
    secureServer?.addHook('onResponse', async (request, reply) => {
      if (webRtcRequests.responses.length < 128 && (request.url === '/_linkspan/webrtc' || /^\/joko\.v1\.[A-Za-z]+\/[A-Za-z]+$/u.test(request.url)))
        webRtcRequests.responses.push({ path: request.url, status: reply.statusCode });
    });
    if (secureServer !== undefined) secureServer.log.level = 'silent';
    const observeTerminal = options.observeDeviceTerminal;
    if (observeTerminal) {
      (secureServer ?? server).server.on("request", (request, response) => {
        const method = /^\/joko\.v1\.DeviceTerminalService\/([A-Za-z]+)$/u.exec(request.url ?? "")?.[1];
        if (request.method !== "POST" || !method) return;
        observeTerminal(method);
        response.once("finish", () => observeTerminal(method, response.statusCode));
      });
    }
    if (options.observeIdentityTransport) {
      const observe = options.observeIdentityTransport;
      (secureServer ?? server).server.on("request", (request, response) => {
        if (request.method === "POST" && request.url === "/joko.v1.ConnectionService/GetServerInfo") {
          response.once("finish", () => observe("server_info", response.statusCode));
        }
      });
    }
    const backendOrigin = secureServer === undefined ? baseUrl : await secureServer.listen({ host: '127.0.0.1', port: 0 });
    if (serverAccess) await serverAccess.attach(createServerAccessRuntime(application, backendOrigin));
    const linkspan = createLinkspanIngress(application, { backendOrigin, server: server.server });
    const httpConnect = options.httpConnect ? await createHttpConnectFixture(application, backendOrigin, new URL(baseUrl).host) : undefined;
    // This fixture owns the node key, like a trusted local bootstrap. Reused
    // ephemeral ports must not inherit another test node's in-memory pin.
    replaceEndpointTrust({ origin: baseUrl, endpointPublicKey: linkspanIdentity.publicKey, serverId,
      ...(httpConnect === undefined ? {} : { transportKind: "http-connect", endpointTransport: httpConnect.transport }) });

    return new OrchestratorE2eFixture({
      rootDirectory,
      workspaceDirectory,
      databasePath,
      baseUrl,
      application,
      adapters,
      targets,
      server,
      publicConnectionSuspensions,
      secureServer,
      webRtcRequests,
      linkspan,
      httpConnect,
      connections,
      cleanupDelayMs: Math.min(250, Math.max(0, ...profiles.map((profile) => profile.streamDelayMs ?? 0)) + 25),
      removeRootOnClose: ownsRoot && options.keepRoot !== true
    });
  }

  clients(authKey: string): E2eClients {
    return createE2eClients(this.baseUrl, authKey);
  }

  get webRtcSignalingRequests(): number { return this.#webRtcRequests.count; }
  get webRtcResponses(): readonly { path: string; status: number }[] { return this.#webRtcRequests.responses; }
  get httpConnectTransport(): Extract<EndpointTransport, { readonly kind: "http-connect" }> | undefined { return this.#httpConnect?.transport; }
  get httpConnectRequests(): number { return this.#httpConnect?.requests() ?? 0; }

  async pair(displayName = "E2E client", deviceKind?: DeviceKind): Promise<PairedClient> {
    const native = deviceKind === DeviceKind.MOBILE || deviceKind === DeviceKind.DESKTOP || deviceKind === DeviceKind.SERVICE;
    const device = { deviceDisplayName: displayName, deviceKind,
      ...(native ? { deviceNameSource: { defaultDisplayName: displayName } } : {}) };
    const begun = await this.anonymous.connection.beginPairing(device);
    if (begun.challenge === undefined) throw new Error("Orchestrator did not return a pairing challenge.");
    const completed = await this.anonymous.connection.completePairing({
      challengeId: begun.challenge.challengeId,
      humanCode: this.pairingCode(begun.challenge.challengeId),
      ...device
    });
    const authKey = completed.result?.authKey;
    const connectionId = completed.result?.connection?.connectionId;
    const deviceId = completed.result?.device?.deviceId;
    if (!authKey || !connectionId || !deviceId) throw new Error("Orchestrator did not return the one-time connection credential and Device binding.");
    return { authKey, connectionId, deviceId, clients: this.clients(authKey) };
  }

  pairingCode(challengeId: string): string {
    const code = this.#connections.pairingCodes.get(challengeId);
    if (code === undefined) throw new Error(`The fixture supervisor did not observe pairing challenge ${challengeId}.`);
    return code;
  }

  targetId(backendId?: string): string {
    const id = backendId ?? this.adapters.keys().next().value;
    const target = id === undefined ? undefined : this.targets.get(id);
    if (target === undefined) throw new Error(`No fixture target exists for Backend ${String(id)}.`);
    return target;
  }

  adapter(backendId?: string): InstrumentedFakeAdapter {
    const id = backendId ?? this.adapters.keys().next().value;
    const adapter = id === undefined ? undefined : this.adapters.get(id);
    if (adapter === undefined) throw new Error(`No fixture adapter exists for Backend ${String(id)}.`);
    return adapter;
  }

  dropPublicConnections(): void {
    this.#server.server.closeAllConnections();
  }

  // Only for a stopped client. A live WebRTC data channel can outlast its
  // signaling socket. Block fresh dials at the fixture's original public port.
  interruptPublicListener() {
    const server = this.#server.server;
    let attempts = 0;
    const interrupt = (socket: Socket) => { attempts++; socket.destroy(); };
    server.prependListener("connection", interrupt);
    return {
      get attempts() { return attempts; },
      restore() { server.removeListener("connection", interrupt); }
    };
  }

  observePublicRequests(listener: (request: IncomingMessage, response: ServerResponse) => void): () => void {
    // The secure bridge receives the decrypted RPCs for the native mobile transports.
    const server = (this.#secureServer ?? this.#server).server;
    server.prependListener("request", listener);
    return () => server.removeListener("request", listener);
  }

  suspendPublicEventStreams(): () => void {
    const rejectStream = (request: IncomingMessage): void => {
      if (request.url?.split("?", 1)[0] === "/joko.v1.EventService/StreamEvents") request.socket.destroy();
    };
    this.#server.server.prependListener("request", rejectStream);
    this.dropPublicConnections();
    return () => { this.#server.server.removeListener("request", rejectStream); };
  }

  /** Browser contexts do not reliably put a SharedWorker offline. Cut the
   * original authenticated client at the server, including snapshot retries,
   * while the independent manager can continue producing durable events. */
  suspendPublicClientConnection(connectionId: string, rpcPath?: string): (() => void) & { readonly blockedRequests: number } {
    this.application.store.getConnection(connectionId);
    let blockedRequests = 0;
    const matchesClient = (request: IncomingMessage): boolean => {
      if (rpcPath !== undefined && request.url?.split("?", 1)[0] !== rpcPath) return false;
      try {
        return this.#connections.authenticate(request.headers.authorization).id === connectionId;
      } catch { return false; }
    };
    const rejectClient = (request: IncomingMessage): boolean => {
      if (!matchesClient(request)) return false;
      blockedRequests++;
      return true;
    };
    this.#publicConnectionSuspensions.add(rejectClient);
    for (const request of this.#publicRequests) {
      if (matchesClient(request)) request.socket.destroy();
    }
    return Object.defineProperty(() => { this.#publicConnectionSuspensions.delete(rejectClient); }, "blockedRequests", { get: () => blockedRequests }) as (() => void) & { readonly blockedRequests: number };
  }

  async close(options: { readonly removeRoot?: boolean } = {}): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#httpConnect?.close();
    await this.#linkspan.close();
    await this.#secureServer?.close();
    await this.#server.close();
    if (this.#cleanupDelayMs > 0) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, this.#cleanupDelayMs));
    }
    await this.application.close();
    if (options.removeRoot ?? this.#removeRootOnClose) {
      await rm(this.rootDirectory, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

/** A local one-authority CONNECT fixture, not an upstream frps acceptance test. */
async function createHttpConnectFixture(application: OrchestratorApplication, backendOrigin: string, authority: string) {
  const ingress = createLinkspanTcpIngress(application, { backendOrigin });
  const target = await ingress.listen();
  const sockets = new Set<Duplex>();
  let requests = 0;
  const track = (socket: Duplex): void => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); };
  const proxy = createHttpServer({ maxHeaderSize: 4096 }, (_request, reply) => { reply.writeHead(404); reply.end(); });
  proxy.maxConnections = 32;
  proxy.on("connection", track);
  proxy.on("connect", (request, socket, head) => {
    if (request.url !== authority || request.headers.authorization !== undefined || request.headers["proxy-authorization"] !== undefined) {
      socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n"); return;
    }
    requests++;
    const upstream = createConnection({ host: target.address, port: target.port }); track(upstream);
    socket.on("error", () => upstream.destroy()); upstream.on("error", () => socket.destroy());
    socket.once("close", () => upstream.destroy());
    upstream.once("close", () => { if (!upstream.readableEnded) socket.destroy(); });
    upstream.once("connect", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      socket.pipe(upstream); upstream.pipe(socket);
    });
  });
  try {
    await new Promise<void>((resolve, reject) => { proxy.once("error", reject); proxy.listen(0, "127.0.0.1", () => { proxy.removeListener("error", reject); resolve(); }); });
    const address = proxy.address();
    if (address === null || typeof address === "string") throw new Error("The CONNECT fixture did not acquire a port.");
    const transport: Extract<EndpointTransport, { readonly kind: "http-connect" }> = { kind: "http-connect", proxyOrigin: `http://127.0.0.1:${address.port}`, authority };
    return { transport, requests: () => requests,
      async close(): Promise<void> {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve, reject) => proxy.close(error => error === undefined ? resolve() : reject(error)));
        await ingress.close();
      } };
  } catch (error) { for (const socket of sockets) socket.destroy(); proxy.close(); await ingress.close(); throw error; }
}

export function sha256(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export async function closeCompactNavigationDrawer(page: Page): Promise<void> {
  const scrim = page.locator(".panel-scrim--navigation");
  if (await scrim.isVisible()) {
    await page.locator(".sidebar.is-open").getByRole("button", { name: "Close navigation", exact: true }).click();
  }
  await scrim.waitFor({ state: "hidden", timeout: 15_000 });
}

export async function pairMountedNode(page: Page, fixture: Pick<OrchestratorE2eFixture, "anonymous" | "baseUrl" | "pairingCode">, name: string): Promise<void> {
  const chooser = page.locator(".connection-card");
  try {
    await chooser.getByRole("button", { name: "Add Joko node", exact: true }).click({ timeout: Math.max(20_000, nativeRunTimeoutMs) });
  } catch (cause) {
    const alerts = await page.getByRole("alert").allTextContents().catch(() => []);
    throw new Error(`The mounted browser did not open the pairing form for ${name}. ${JSON.stringify(alerts.slice(0, 4).map(text => text.slice(0, 240)))}`, { cause });
  }
  await page.locator("details.device-authorization__manual > summary").click();
  await page.getByLabel("Joko node address").fill(fixture.baseUrl);
  await page.getByLabel("Device name").fill(name);
  const { challenge } = await fixture.anonymous.connection.beginPairing({ deviceDisplayName: name });
  await page.getByLabel("Pairing code").fill(fixture.pairingCode(challenge!.challengeId));
  await page.locator("form.pair-form button[type=submit]").click();
  await chooser.waitFor({ state: "hidden", timeout: 25_000 });
}

export async function waitForMountedConnection(page: Page): Promise<void> {
  try {
    await page.locator(".app").waitFor({ timeout: 30_000 });
  } catch (cause) {
    const alerts = await page.getByRole("alert").allTextContents().catch(() => []);
    throw new Error(`The mounted browser did not rejoin its saved node. ${JSON.stringify(alerts.slice(0, 4).map(text => text.slice(0, 240)))}`, { cause });
  }
}

export async function reconnectSavedMountedNode(page: Page, origin: string): Promise<void> {
  const chooser = page.locator(".connection-card");
  await chooser.or(page.locator(".app")).first().waitFor({ timeout: 30_000 });
  if (await chooser.isVisible()) {
    await chooser.getByRole("button", { name: "Saved nodes", exact: true }).click();
    await chooser.locator(".profile-card").filter({ has: page.getByText(origin, { exact: true }) })
      .getByRole("button", { name: "Connect", exact: true }).click();
  }
  await waitForMountedConnection(page);
}

export async function selectSystemTheme(page: Page): Promise<void> {
  const previousRoute = await page.evaluate(() => {
    const previous = location.hash;
    location.hash = "#/settings/general";
    return previous;
  });
  const picker = page.getByRole("radiogroup", { name: "Theme", exact: true });
  await picker.getByRole("radio", { name: "System", exact: true }).click();
  await picker.getByRole("radio", { name: "System", exact: true, checked: true, disabled: false }).waitFor();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "system");
  await page.evaluate(route => { location.hash = route; }, previousRoute);
}

export async function setBrowserColorScheme(page: Page, colorScheme: "light" | "dark", reducedMotion: "reduce" | "no-preference" = "reduce"): Promise<void> {
  await page.emulateMedia({ colorScheme, reducedMotion });
  await page.waitForFunction(expected => getComputedStyle(document.documentElement).colorScheme === expected, colorScheme);
}

export async function routeFixtureDiscovery(context: BrowserContext, baseUrl: string): Promise<void> {
  // Keep the browser's optional default-node probes inside the test fixture.
  await context.route(/^http:\/\/(?:127\.0\.0\.1|localhost):4318\/joko\.v1\.ConnectionService\/(?:GetServerInfo|ListDiscoveredNodes)$/u, async route => {
    const { pathname } = new URL(route.request().url());
    const response = await route.fetch({ url: new URL(pathname, baseUrl).href, maxRetries: 0 });
    await route.fulfill({ response });
  });
}

export async function waitFor<T>(
  read: () => Promise<T>,
  predicate: (value: T) => boolean,
  label: string,
  timeoutMs = conditionTimeoutMs
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T;
  do {
    last = await read();
    if (predicate(last)) return last;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}. Last value: ${JSON.stringify(last!, bigintJson)}`);
}

function bigintJson(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}

async function freeFixturePort(host: string): Promise<number> {
  const probe = createPortProbe();
  await new Promise<void>((resolve, reject) => { probe.once("error", reject); probe.listen(0, host, resolve); });
  const address = probe.address();
  if (!address || typeof address === "string") throw new Error("The fixture could not reserve a port on its public interface.");
  const port = address.port;
  await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  return port;
}
