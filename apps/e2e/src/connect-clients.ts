import { createClient, type Client, type Interceptor } from "@connectrpc/connect";
import { createConnectTransport as createPinnedTransport } from "@joko/connection-transport/node";
import { createConnectTransport } from "@connectrpc/connect-node";
import {
  ArtifactService,
  BackendService,
  BrowserService,
  CollaborationService,
  ComposerDraftService,
  ConnectionService,
  ContactService,
  DevicePeerService,
  EventService,
  ExternalSessionImportService,
  HistoryMaintenanceService,
  HostedAgentService,
  ExtensionService,
  ExtensionTaskService,
  InteractionService,
  InputHandoffService,
  ManagedModelRuntimeService,
  MessagingService,
  OperationService,
  ObjectiveService,
  PartnerService,
  PartnerGroupService,
  PartnerNetworkService,
  PartnerRoutineService,
  PartnerImportService,
  PhoneDiagnosticsService,
  PiService,
  PortableSessionService,
  ProviderGroupService,
  ProviderSharingService,
  QueueService,
  RemoteHostService,
  RunService,
  SchedulerService,
  SessionService,
  SubagentService,
  SettingsService,
  SkillService,
  TargetService,
  TerminalService,
  DeviceTerminalService,
  ToolService,
  VoiceInputService,
  WorktreeService,
  TaskActivityService,
  WorkspaceService as WorkspaceContractService
} from "@joko/contracts";

import { rpcTimeoutMs } from "./test-deadlines.js";

export interface E2eClients {
  readonly connection: Client<typeof ConnectionService>;
  readonly collaboration: Client<typeof CollaborationService>;
  readonly composerDraft: Client<typeof ComposerDraftService>;
  readonly contact: Client<typeof ContactService>;
  readonly devicePeer: Client<typeof DevicePeerService>;
  readonly event: Client<typeof EventService>;
  readonly externalSessionImport: Client<typeof ExternalSessionImportService>;
  readonly extension: Client<typeof ExtensionService>;
  readonly extensionTasks: Client<typeof ExtensionTaskService>;
  readonly operation: Client<typeof OperationService>;
  readonly objective: Client<typeof ObjectiveService>;
  readonly partner: Client<typeof PartnerService>;
  readonly partnerGroup: Client<typeof PartnerGroupService>;
  readonly partnerNetwork: Client<typeof PartnerNetworkService>;
  readonly partnerRoutine: Client<typeof PartnerRoutineService>;
  readonly partnerImport: Client<typeof PartnerImportService>;
  readonly phoneDiagnostics: Client<typeof PhoneDiagnosticsService>;
  readonly backend: Client<typeof BackendService>;
  readonly target: Client<typeof TargetService>;
  readonly session: Client<typeof SessionService>;
  readonly subagent: Client<typeof SubagentService>;
  readonly portableSession: Client<typeof PortableSessionService>;
  readonly providerGroup: Client<typeof ProviderGroupService>;
  readonly providerSharing: Client<typeof ProviderSharingService>;
  readonly settings: Client<typeof SettingsService>;
  readonly skill: Client<typeof SkillService>;
  readonly run: Client<typeof RunService>;
  readonly queue: Client<typeof QueueService>;
  readonly remoteHost: Client<typeof RemoteHostService>;
  readonly scheduler: Client<typeof SchedulerService>;
  readonly inputHandoff: Client<typeof InputHandoffService>;
  readonly interaction: Client<typeof InteractionService>;
  readonly managedModelRuntime: Client<typeof ManagedModelRuntimeService>;
  readonly messaging: Client<typeof MessagingService>;
  readonly workspace: Client<typeof WorkspaceContractService>;
  readonly artifact: Client<typeof ArtifactService>;
  readonly historyMaintenance: Client<typeof HistoryMaintenanceService>;
  readonly hostedAgent: Client<typeof HostedAgentService>;
  readonly tool: Client<typeof ToolService>;
  readonly voiceInput: Client<typeof VoiceInputService>;
  readonly browser: Client<typeof BrowserService>;
  readonly pi: Client<typeof PiService>;
  readonly terminal: Client<typeof TerminalService>;
  readonly deviceTerminal: Client<typeof DeviceTerminalService>;
  readonly worktree: Client<typeof WorktreeService>;
  readonly taskActivity: Client<typeof TaskActivityService>;
}

export interface PairedClient {
  readonly authKey: string;
  readonly connectionId: string;
  readonly deviceId: string;
  readonly clients: E2eClients;
}

export function createE2eClients(baseUrl: string, authKey?: string, timeoutMs = rpcTimeoutMs, endpointPublicKey?: string): E2eClients {
  const interceptors: Interceptor[] = authKey === undefined ? [] : [
    (next) => (request) => {
      request.header.set("authorization", `Bearer ${authKey}`);
      return next(request);
    }
  ];
  const transportOptions = {
    baseUrl,
    httpVersion: "1.1" as const,
    useBinaryFormat: true,
    interceptors,
    defaultTimeoutMs: timeoutMs
  };
  const transport = endpointPublicKey === undefined ? createConnectTransport(transportOptions)
    : createPinnedTransport({ ...transportOptions, endpointPublicKey });
  return {
    connection: createClient(ConnectionService, transport),
    collaboration: createClient(CollaborationService, transport),
    composerDraft: createClient(ComposerDraftService, transport),
    contact: createClient(ContactService, transport),
    devicePeer: createClient(DevicePeerService, transport),
    event: createClient(EventService, transport),
    externalSessionImport: createClient(ExternalSessionImportService, transport),
    extension: createClient(ExtensionService, transport),
    extensionTasks: createClient(ExtensionTaskService, transport),
    operation: createClient(OperationService, transport),
    objective: createClient(ObjectiveService, transport),
    partner: createClient(PartnerService, transport),
    partnerGroup: createClient(PartnerGroupService, transport),
    partnerNetwork: createClient(PartnerNetworkService, transport),
    partnerRoutine: createClient(PartnerRoutineService, transport),
    partnerImport: createClient(PartnerImportService, transport),
    phoneDiagnostics: createClient(PhoneDiagnosticsService, transport),
    backend: createClient(BackendService, transport),
    target: createClient(TargetService, transport),
    session: createClient(SessionService, transport),
    subagent: createClient(SubagentService, transport),
    portableSession: createClient(PortableSessionService, transport),
    providerGroup: createClient(ProviderGroupService, transport),
    providerSharing: createClient(ProviderSharingService, transport),
    settings: createClient(SettingsService, transport),
    skill: createClient(SkillService, transport),
    run: createClient(RunService, transport),
    queue: createClient(QueueService, transport),
    remoteHost: createClient(RemoteHostService, transport),
    scheduler: createClient(SchedulerService, transport),
    inputHandoff: createClient(InputHandoffService, transport),
    interaction: createClient(InteractionService, transport),
    managedModelRuntime: createClient(ManagedModelRuntimeService, transport),
    messaging: createClient(MessagingService, transport),
    workspace: createClient(WorkspaceContractService, transport),
    artifact: createClient(ArtifactService, transport),
    historyMaintenance: createClient(HistoryMaintenanceService, transport),
    hostedAgent: createClient(HostedAgentService, transport),
    tool: createClient(ToolService, transport),
    voiceInput: createClient(VoiceInputService, transport),
    browser: createClient(BrowserService, transport),
    pi: createClient(PiService, transport),
    terminal: createClient(TerminalService, transport),
    deviceTerminal: createClient(DeviceTerminalService, transport),
    worktree: createClient(WorktreeService, transport),
    taskActivity: createClient(TaskActivityService, transport)
  };
}
