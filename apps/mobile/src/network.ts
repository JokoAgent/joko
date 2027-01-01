import { remoteDesktopPeerKey } from "./remote-desktop-peer";
import { Code, ConnectError, createClient, type Interceptor, type Transport } from "@connectrpc/connect";
import { encodePartnerProfilePreferences, mapSparseProfiles, type WorktreeSparseCatalog } from "@joko/contracts";
import type { MobileBranchRpc } from "./mobile-worktree-branch";
import { watchWorktreePreferences, readCheckoutDefault, readWorktreeSourcePreference, writeWorktreeSourcePreference, projectCheckout, type ProjectCheckout, createProjectCreationClient, type ProjectCreationClient } from "@joko/connection-transport";
import { isViewedPartnerReply, type ViewedPartnerPrivateThread, type ViewedPartnerReply } from "@joko/contracts";
import type { DiscoverNativeSessionsResponse, NativeSessionCandidate } from "@joko/contracts";
import { projectAutomationPreview, type ProjectAutomationPreview } from "@joko/contracts";
import { readProjectArtwork, type ProjectArtworkPreview, type ListProjectDirectoriesResponse, type ListReviewedSshProjectDirectoriesResponse } from "@joko/contracts";
import { readMobileDirectoryPage, readMobileProjectReview, type MobileProjectReview } from "./mobile-projects";
import { readReviewedSshDirectoryPage } from "@joko/connection-transport";
import { encodeModelSpeed, MobilePartnerVoiceService, type CarPlayTask, type ControlDesktopVoiceConversationRequest, type ControlDesktopVoiceConversationResponse } from "@joko/contracts";
import { acknowledgeViewedPartnerPrivateThread, createProviderAccountResetApi, readHistoryForkSource, type HistoryForkLocation } from "@joko/connection-transport";
import { streamLiveEvents, streamTaskActivity, taskArchivePort, type ArchiveProtection, type TaskArchivePort } from "@joko/connection-transport";
import { createExternalSessionImportClient, newComposerDraftPort, pairedDraftPort, watchPairedDraftPresence, type ExternalSessionImportClient, type PairedDraftPort, type PairedDraftPresenceState } from "@joko/connection-transport";
import { ProviderGroupService, selectableTaskModelGroupConfig, type ProviderGroupRebalanceSuggestion } from "@joko/contracts";
import { createProviderSharingApi, HostedAgentService, ProviderSharingService, type ProviderSharingInsights, type ProviderSharingReceived } from "@joko/contracts";
import type { MobileProviderSharingApi } from "./mobile-provider-sharing";
import type { MobileTaskModelGroupCatalog, MobileTaskModelGroupChoice, MobileTaskModelGroupMedia } from "./mobile-task-model-groups";
import { readSessionArchivePreview, type SessionArchivePreview } from "@joko/contracts";
import { mobileMediaByteCache } from "./mobile-media-byte-cache";
import { mobileBlobSha256 } from "./mobile-blob-digest";
import { readMobileExtensionMainViewResource } from "./mobile-extension-main-view-resource";
import { projectMobileExtensionPackagePreview, type MobileExtensionPackagePreview } from "./mobile-extension-packages";
import { EXTENSION_MAIN_VIEW_KEEPALIVE_HEADER, ExtensionOAuthService, ExtensionNetworkService, type CredentialUploadTicket } from "@joko/contracts";
import type { MobileConnectionProfile } from "./connection-storage";
import { projectPartnerDeletion, type PartnerDeletionView, type PartnerDeletionResult } from "@joko/contracts";
import { projectPartnerRestart, type PartnerRestartView, type PartnerRestartResult } from "@joko/contracts";
import { partnerSessionTaskAction, projectPartnerSessionTask, type PartnerSessionTaskView } from "@joko/contracts";
import { base64Decode, base64Encode, sizeDelimitedEncode } from "@bufbuild/protobuf/wire";
import { create } from "@bufbuild/protobuf";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { OperationMutationSchema } from "@joko/contracts";
import { PhoneDiagnosticsService, type PhoneDiagnosticRequest, type ResolvePhoneDiagnosticRequestRequest,
  type ResolvePhoneDiagnosticRequestResponse } from "@joko/contracts";
import { DevicePeerService, DevicePeerWakeStatus, DeviceTerminalService, PiReleaseService, PiReleaseStateSchema, RemoteHostService, type CheckPiReleasesResponse, type PiReleaseState, type DevicePeerWakeTarget, type RemoteHost,
  type WakeDevicePeerResponse } from "@joko/contracts";
import { parseTaskSettingsLink, RemoteDesktopSystemActionKind, type RemoteDesktopSystemAction } from "@joko/contracts";
import { CollaborationService } from "@joko/contracts";
import { ObjectiveService } from "@joko/contracts";
import { McpAppService, McpAppNativeService } from "@joko/contracts";
import { ExtensionCardService, ExtensionTaskService, extensionCardFormDeliveryScope } from "@joko/contracts";
import type { MobileMcpAppApi } from "./mobile-mcp-app-api";
import { createMobileObjectiveRpc, projectMobileObjectiveLimits, type MobileObjectiveLimits, type MobileObjectiveRpc } from "./mobile-objective";
import { createMobileCollaborationRpc, type MobileCollaborationRpc } from "./mobile-collaboration";
import type { CollaborationDraftLead, GetPairedWorkerOperationResponse, ListCollaborationExecutionTargetsResponse } from "@joko/contracts";
import type { CollaborationSettings } from "@joko/contracts";
import { mobileTaskHeaderRole, type MobileTaskHeaderRole } from "./mobile-task-header-role";
import { protoPartnerAvatar } from "@joko/contracts";
import type { MobilePartnerAvatarIdentity } from "./mobile-partner-avatar";
import { MobilePartnerCreationRejected, projectMobilePartnerCreationOptions, projectMobilePartnerCreationResult,
  type MobilePartnerCreationOptions, type MobilePartnerCreationDraft, type MobilePartnerCreationResult } from "./mobile-partner-creation";
import { createConnectTransport, createConnectionFetch, rememberEndpointTrust, trustedEndpointPublicKey, type ExtensionLibraryFileMatch } from "@joko/connection-transport";
import { allowsUnpinnedEndpoint, assertTrustedEndpointServerId, EndpointTrustError, endpointTransportForNewDevice, formatTrustedNodeInvitation, irohTransportForRecipient, isLoopbackEndpoint, normalizeEndpointPublicKey, pairingVerificationOrigin, requireIrohRelayInvitationRequest, trustedEndpointTransport, trustedEndpointTransportKind, type NewDeviceAuthorizationOptions, type NodePairingInvitation, type EndpointTransportKind } from "@joko/connection-transport/trust";
import type { MobilePushRetirementRoute } from "./mobile-push-device-store";
import { createPartnerImportApi, PartnerImportService, type PartnerImportApi,
  createPartnerAutonomyApi, createPartnerNightlyLearningApi, createPartnerRoutineApi, PartnerRoutineService, type PartnerAutonomyApi } from "@joko/contracts";
import { createPartnerHomeApi, PartnerHomeService, type PartnerHomeApi } from "@joko/contracts";
import { createPartnerGroupApi, PartnerGroupService, type PartnerGroupApi } from "@joko/contracts";
import { createMobilePartnerNetworkApi, type MobilePartnerNetworkApi } from "./mobile-partner-network";
import { createMobilePartnerIdentityApi, type MobilePartnerIdentityApi } from "./mobile-partner-identity";
import { createPartnerMemoryApi, createSavedMemoryApi, type PartnerMemoryApi } from "@joko/contracts";
import { createPartnerConnectionsApi, type PartnerConnectionsApi } from "@joko/contracts";
import { createPartnerSkillsApi, type PartnerSkillsApi } from "@joko/contracts";
import { createMobileInputHandoffApi, readMobileInputHandoffTasks, type MobileInputHandoffApi, type MobileInputHandoffScope, type MobileInputHandoffTask } from "./mobile-input-handoff";
import {
  ArtifactKind, ArtifactSchema, ArtifactService, BackendService, BlobDisposition, ConnectionService, DeviceKind, EventService, FileKind, ImageThumbnailUnavailableReason,
  MobilePushEnvironment as WireMobilePushEnvironment, MobilePushLocale as WireMobilePushLocale,
  MobilePushProvider, OperationService, OperationState, PartnerService, PartnerLifecycle, PermissionMode, RemoteDesktopService, ExtensionService,
  ExtensionLibraryLocationKind,
  ResourceKind, SchedulerService, SessionService, TargetService, VoiceInputService, SettingsService, CredentialService, CredentialKind,
  type VoiceInputServiceSettings, type TestVoiceInputConnectionResponse,
  VoiceInputDictionaryEntrySource, VoiceInputDictionaryLearningActionType,
  VoiceInputDictionaryLearningConfidence, VoiceInputDictionaryTermType,
  nextVoiceDictionaryWatchSequence,
  projectVoiceDictionaryReadOnly, type VoiceDictionaryReadOnlyView,
  WorktreeEligibility, WorktreeService,
  TransferDirection, WorkspaceEntryListingPolicy, WorkspaceFileChangeKind, WorkspaceService,
  SubagentService, type BackgroundTask, type SubagentRun, type SubagentRunDetail, type SubagentTranscriptEntry,
  JOKO_API_VERSION, SessionMessageSearchSemanticMode, SessionMessageSearchSessionStatus,
  CONVERSATION_SEARCH_QUERY_SYNTAX_VERSION, enforceExplicitMessageSearchMatches, parseConversationSearchQuery,
  isPrivateLanDiscoveryHost, validateDiscoveredNode, isRemoteDesktopClipboardVersion,
  type Artifact, type BlobRef, type BlobTransferTicket, type Connection, type Device, type DeviceNameSource, type DevicePeerDescriptor,
  type DevicePeerRouteIdentity, type DiscoveredNodeRecord, type ImageThumbnail,
  type Event, type EventCursor, type FilePreview, type FileRevision, type Operation, type OperationMutation,
  type NativeSessionTree, type PendingBlobUpload, type RuntimeCommand, type Schedule, type ScheduleRunHistory,
  type SchedulerRuntimeSnapshot, type SessionMessageSearchMatch, type SessionResource, type Snapshot, type Target, type TaskTagDeletePreview,
  type WorkspaceEntry, type WorkspaceFileChange, type WorkspaceHtmlReference, type ListPartnerSessionsResponse,
  type RemoteDesktopCapabilities, type RemoteDesktopControlState, type RemoteDesktopCursor,
  type RemoteDesktopDisplayMode, type RemoteDesktopDisplayModeResult, type RemoteDesktopFrameResult,
  type RemoteDesktopClipboardContentRequest, type RemoteDesktopClipboardContentResult,
  type RemoteDesktopClipboardTextRequest, type RemoteDesktopClipboardTextResult,
  type RemoteDesktopIceCandidate, type RemoteDesktopIceExchangeResult, type RemoteDesktopIceServer,
  type RemoteDesktopInputEvent, type RemoteDesktopLease, type RemoteDesktopOfferResult,
  type RemoteDesktopPermissions, type RemoteDesktopStartMode, type RemoteDesktopVideoSettings,
  type WorkspaceSearchMatch, type WorkspaceChangeSet, type WorkspaceRewindPreview
} from "@joko/contracts";
import {
  canonicalWorkspacePath,
  normalizeMediaType,
  workspaceEntryRevisionKey,
  workspaceParentPath
} from "./workspace-files";
import {
  projectMobileVoiceCapability,
  projectMobileVoiceSession,
  type MobileVoiceCapability,
  type MobileVoiceSession
} from "./mobile-voice-input";
import {
  MAXIMUM_MOBILE_VOICE_ADVICE_TEXT_CHARACTERS,
  type MobileVoiceDictionaryAdviceDraft,
  type MobileVoiceDictionaryLearningAction
} from "./mobile-voice-dictionary";
import type { MobileVoiceRefinementContext } from "./mobile-voice-input";
import { assertMobileVoiceServiceSettings } from "./mobile-voice-service-settings";
import { normalizeMobileVoiceRecognitionContext, type MobileVoiceRecognitionContext } from "./mobile-voice-recognition-context";
import {
  mobileVoiceDictionaryLearningRequest,
  projectMobileVoiceDictionarySnapshot,
  type MobileVoiceDictionarySnapshot
} from "./mobile-voice-dictionary-service";
import {
  projectMobilePartners, projectMobilePrivateDetail, projectMobilePrivateReadResponse, projectMobilePrivateReadState,
  projectMobilePrivateThreads, validMobilePartnerId,
  type MobilePartner, type MobilePrivateDetail, type MobilePrivateReadState,
  type MobilePrivateThread
} from "./mobile-partner-private";
import {
  projectMobilePartnerCatalog,
  mobilePartnerPermissionToProto,
  projectMobilePartnerProfile,
  projectMobilePartnerReadResponse,
  type MobilePartnerActivity,
  type MobilePartnerCatalog
} from "./mobile-partner-directory";
import { projectMobilePartnerProfileOptions, projectMobilePartnerProfileUpdate,
  type MobilePartnerProfileDraft, type MobilePartnerProfileOptions } from "./mobile-partner-profile";
import { projectMobilePartnerTaskOutputs } from "./mobile-partner-task-outputs";
import { projectMobilePartnerInitializationRetry } from "./mobile-partner-initialization";
import type { MobilePartnerDirectoryProfile } from "./mobile-partner-directory";
import { projectMobilePartnerWorkingStatus } from "./mobile-partner-working";
import { toPartnerWorkingPhase, workingStatusTurnKey, type SessionWorkingStatus } from "@joko/contracts";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import {
  collectMobileExtensionCatalog,
  projectMobileExtension,
  projectMobileExtensionMainViewSurface,
  type MobileExtension,
  type MobileExtensionCatalog,
  type MobileExtensionCredentialKind,
  type MobileExtensionMainViewSurface
} from "./mobile-extensions";
import {
  normalizeMobileExtensionLibraryCandidate,
  projectMobileExtensionLibraryGraceList,
  projectMobileExtensionLibraryLocation,
  projectMobileExtensionLibraryLocationValidation,
  projectMobileExtensionLibraryOverview,
  projectMobileExtensionLibraryTrash,
  projectMobileExtensionLibraryTrashList,
  projectMobileExtensionLibraryWarnings,
  type MobileExtensionLibraryGraceEntry,
  type MobileExtensionLibraryLocationValidation,
  type MobileExtensionLibraryOverview,
  type MobileExtensionLibraryTrashEntry
} from "./mobile-extension-library";
import {
  assertMobileExtensionLibraryCallResult,
  mapMobileExtensionLibraryCall,
  projectMobileExtensionLibraryCallResult,
  projectMobileExtensionLibrarySession,
  type MobileExtensionLibraryCall,
  type MobileExtensionLibraryCallResult,
  type MobileExtensionLibrarySession
} from "./mobile-extension-library-runtime";

export interface PairedCredential {
  readonly entryId?: string;
  readonly endpointPublicKey?: string;
  readonly transportKind?: EndpointTransportKind;
  readonly profileId: string;
  readonly origin: string;
  readonly serverId: string;
  readonly connectionId: string;
  readonly deviceId: string;
  readonly displayName: string;
  readonly authKey: string;
}

export interface NodeIdentity {
  readonly serverId: string;
  readonly displayName: string;
  readonly version: string;
  readonly apiVersion: string;
  readonly health: number;
  readonly pairingEnabled: boolean;
}

export type MobilePushEnvironment = "sandbox" | "production" | "fcm" | "android_direct";
export type MobilePushLocale = "en" | "zh-CN" | "zh-TW" | "ja" | "ko";

export interface MobilePushRevocationTicket {
  readonly serverId: string;
  readonly registrationId: string;
  readonly secret: string;
}

export interface MobilePushRegistrationInput {
  readonly expectedDeviceRevision: bigint;
  readonly environment: MobilePushEnvironment;
  readonly locale: MobilePushLocale;
  readonly deviceToken: string;
  readonly ticket: MobilePushRevocationTicket;
  readonly previewEnabled?: boolean;
  readonly groupPreviewEnabled?: boolean;
}

export interface MobilePushRegistrationResult {
  readonly registrationId: string;
  readonly connectionId: string;
  readonly deviceId: string;
  readonly environment: MobilePushEnvironment;
  readonly locale: MobilePushLocale;
  readonly expiresAt: number;
  readonly revision: bigint;
  readonly ticket: MobilePushRevocationTicket;
}

export interface MobilePushCapabilityResult {
  readonly supported: boolean;
  readonly unavailableReasonCode?: string;
}

export interface MobileNetwork {
  getPhoneDiagnosticRequest?(credential: PairedCredential, sessionId: string, generation: bigint,
    signal: AbortSignal): Promise<PhoneDiagnosticRequest | undefined>;
  resolvePhoneDiagnosticRequest?(credential: PairedCredential, request: Omit<Partial<ResolvePhoneDiagnosticRequestRequest>, "$typeName">,
    signal: AbortSignal): Promise<ResolvePhoneDiagnosticRequestResponse>;
  discoverNativeSessions?(credential: PairedCredential, targetId: string, signal: AbortSignal): Promise<readonly NativeSessionCandidate[]>;
  controlPartnerVoice?(credential: PairedCredential, partnerId: string, control: ControlDesktopVoiceConversationRequest,
    signal?: AbortSignal, carPlay?: { recentTask: boolean }): Promise<ControlDesktopVoiceConversationResponse>;
  watchCarPlayTasks?(credential: PairedCredential, signal: AbortSignal): AsyncIterable<readonly CarPlayTask[]>;
  readCarPlayConclusion?(credential: PairedCredential, task: CarPlayTask, signal: AbortSignal): Promise<string>;
  deviceAuthorizationTransport?(invitation: import('@joko/connection-transport/device-authorization').DeviceTarget): Transport;
  deviceAuthorizationOwner?(credential: PairedCredential, assertCurrent: () => void): import('@joko/connection-transport/device-authorization').DeviceAuthorizationOwner;
  serverAccess?(credential: PairedCredential, assertCurrent: () => void): import('@joko/connection-transport/server-access').ServerAccessClient;
  listModelSourceRemoteHosts?(credential: PairedCredential, targetId: string, signal?: AbortSignal): Promise<readonly RemoteHost[]>;
  listModelSourceDevicePeers?(credential: PairedCredential, signal?: AbortSignal): Promise<readonly DevicePeerDescriptor[]>;
  getSessionRuntimeControl?(credential: PairedCredential, sessionId: string,
    signal?: AbortSignal): Promise<import("@joko/contracts").TaskShareRuntimeControl>;
  readHistoryForkSource?(credential: PairedCredential, location: HistoryForkLocation, signal: AbortSignal): ReturnType<typeof readHistoryForkSource>;
  readRuntimeHandoff?(credential: PairedCredential, sessionId: string, eventId: string,
    signal: AbortSignal): Promise<import("@joko/contracts").RuntimeHandoffInspection | undefined>;
  inputHandoffApi?(credential: PairedCredential, scope: MobileInputHandoffScope): MobileInputHandoffApi;
  listInputHandoffTasks?(credential: PairedCredential, signal: AbortSignal): Promise<readonly MobileInputHandoffTask[]>;
  mcpAppApi?(credential: PairedCredential, ownerKey: string): MobileMcpAppApi;
  extensionCardApi?(credential: PairedCredential): import("./mobile-extension-card-api").MobileExtensionCardApi;
  getProviderUsage?(credential: PairedCredential, backendId: string, providerId: string,
    signal?: AbortSignal): Promise<import("@joko/contracts").ProviderAccountUsageSnapshot | undefined>;
  getHomeUsage?(credential: PairedCredential, signal: AbortSignal, days?: 1 | 7): Promise<import("@joko/contracts").UsageHistory | undefined>;
  listReceivedProviderShares?(credential: PairedCredential, signal: AbortSignal): Promise<readonly ProviderSharingReceived[]>;
  providerSharingOwner?(credential: PairedCredential, check: () => void, lifetime: AbortSignal): MobileProviderSharingApi;
  getReceivedProviderShareQuota?(credential: PairedCredential, joinId: string, signal: AbortSignal): Promise<ProviderSharingInsights | undefined>;
  providerAccountResets?(credential: PairedCredential, ownerKey: string, newId: () => string, assertCurrent: (backendId: string, providerId: string) => void): import("@joko/contracts").ProviderAccountResetApi;
  getTaskProviderGroupRebalance?(credential: PairedCredential, sessionId: string, generation: bigint,
    signal: AbortSignal): Promise<ProviderGroupRebalanceSuggestion | undefined>;
  getTaskPluginContinuation?(credential: PairedCredential, sessionId: string, generation: bigint, failedRunId: string,
    signal: AbortSignal): Promise<import("@joko/contracts").TaskModelGroupSwitch | undefined>;
  objectiveRpc?(credential: PairedCredential, sessionId: string, generation: bigint,
    assertCurrent: (signal: AbortSignal) => void): MobileObjectiveRpc;
  getServiceOperation?(credential: PairedCredential, operationId: string, signal?: AbortSignal): Promise<Operation | undefined>;
  previewWorkerExecution?(credential: PairedCredential, lead: CollaborationDraftLead, device: DevicePeerRouteIdentity | undefined, signal: AbortSignal): Promise<ListCollaborationExecutionTargetsResponse>;
  getPairedWorkerOperation(credential: PairedCredential, original: { goalId: string; callerLeadSessionId: string; operationId: string; requestDigest: string },
    signal?: AbortSignal): Promise<GetPairedWorkerOperationResponse | undefined>;
  collaborationRpc?(credential: PairedCredential, sessionId: string, generation: bigint,
    assertCurrent: (signal: AbortSignal) => void): MobileCollaborationRpc;
  getCollaborationSettings?(credential: PairedCredential, signal?: AbortSignal): Promise<CollaborationSettings>;
  getObjectiveDefaults?(credential: PairedCredential, signal: AbortSignal): Promise<MobileObjectiveLimits | undefined>;
  inspect(origin: string, signal?: AbortSignal): Promise<NodeIdentity>;
  discover(origin: string, signal?: AbortSignal): Promise<readonly DiscoveredNodeRecord[]>;
  requestPairing(origin: string, deviceName: string, platform: string, deviceNameSource: DeviceNameSource, signal?: AbortSignal): Promise<{ identity: NodeIdentity; challengeId: string }>;
  cancelPairing?(origin: string, challengeId: string, signal?: AbortSignal, endpointPublicKey?: string, transportKind?: EndpointTransportKind): Promise<void>;
  authorizeNewDevice?(credential: PairedCredential, signal?: AbortSignal, options?: NewDeviceAuthorizationOptions): Promise<NodePairingInvitation>;
  completePairing(origin: string, challengeId: string, code: string, deviceName: string, platform: string, deviceNameSource: DeviceNameSource, signal?: AbortSignal): Promise<{ credential: PairedCredential; identity: NodeIdentity }>;
  readOwner(credential: PairedCredential, deviceNameSource: DeviceNameSource | undefined, signal?: AbortSignal): Promise<{ connection: Connection; device: Device; snapshot: Snapshot }>;
  listDevicePeerWakeTargets?(credential: PairedCredential, signal: AbortSignal): Promise<readonly DevicePeerWakeTarget[] | undefined>;
  piReleases?(credential: PairedCredential, targetDeviceId?: string): {
    state(signal: AbortSignal): Promise<PiReleaseState>;
    check(signal: AbortSignal): Promise<CheckPiReleasesResponse>;
    select(version: string, revision: bigint, signal: AbortSignal): Promise<PiReleaseState>;
  };
  deviceTerminal?(credential: PairedCredential): import("@connectrpc/connect").Client<typeof DeviceTerminalService>;
  wakeDevicePeer?(credential: PairedCredential, deviceId: string, requestId: string, signal: AbortSignal): Promise<WakeDevicePeerResponse>;
  readDevicePeerWake?(credential: PairedCredential, deviceId: string, requestId: string, signal: AbortSignal): Promise<WakeDevicePeerResponse | undefined>;
  listRemoteDesktopHosts?(credential: PairedCredential, signal?: AbortSignal): Promise<readonly DevicePeerDescriptor[]>;
  getRemoteDesktopCapabilities?(credential: PairedCredential, peer: DevicePeerRouteIdentity,
    signal?: AbortSignal): Promise<RemoteDesktopCapabilities>;
  getRemoteDesktopPermissions?(credential: PairedCredential, peer: DevicePeerRouteIdentity,
    signal?: AbortSignal): Promise<RemoteDesktopPermissions>;
  showRemoteDesktopPermissionGuide?(credential: PairedCredential, peer: DevicePeerRouteIdentity,
    signal?: AbortSignal): Promise<RemoteDesktopPermissions>;
  startRemoteDesktop?(credential: PairedCredential, peer: DevicePeerRouteIdentity, displayId: string,
    mode: RemoteDesktopStartMode, signal?: AbortSignal, control?: boolean, inputHandoffRequestId?: string): Promise<RemoteDesktopLease>;
  heartbeatRemoteDesktop?(credential: PairedCredential, peer: DevicePeerRouteIdentity, leaseId: string,
    signal?: AbortSignal): Promise<RemoteDesktopControlState>;
  stopRemoteDesktop?(credential: PairedCredential, peer: DevicePeerRouteIdentity, leaseId: string,
    exit: { readonly lockScreen: boolean; readonly controlGeneration: bigint; readonly allowPrivacyScreen?: boolean }, signal?: AbortSignal): Promise<void>;
  setRemoteDesktopControl?(credential: PairedCredential, peer: DevicePeerRouteIdentity, leaseId: string,
    enabled: boolean, signal?: AbortSignal): Promise<RemoteDesktopControlState>;
  setRemoteDesktopHostMute?(credential: PairedCredential, peer: DevicePeerRouteIdentity,
    request: import("@joko/contracts").RemoteDesktopHostMuteRequest,
    signal?: AbortSignal): Promise<import("@joko/contracts").RemoteDesktopHostMuteResult>;
  setRemoteDesktopPrivacyScreen?(credential: PairedCredential, peer: DevicePeerRouteIdentity,
    request: import("@joko/contracts").RemoteDesktopPrivacyScreenRequest,
    signal?: AbortSignal): Promise<import("@joko/contracts").RemoteDesktopPrivacyScreenResult>;
  getRemoteDesktopLockState?(credential: PairedCredential, peer: DevicePeerRouteIdentity,
    signal?: AbortSignal): Promise<import("@joko/contracts").RemoteDesktopLockState>;
  requestRemoteDesktopCredentials?(credential: PairedCredential, peer: DevicePeerRouteIdentity,
    request: import("@joko/contracts").RemoteDesktopCredentialRequest,
    signal?: AbortSignal): Promise<import("@joko/contracts").RemoteDesktopCredentialResult>;
  setRemoteDesktopClipboardSync?(credential: PairedCredential, peer: DevicePeerRouteIdentity,
    request: import("@joko/contracts").RemoteDesktopClipboardSyncRequest,
    signal?: AbortSignal): Promise<import("@joko/contracts").RemoteDesktopClipboardSyncResult>;
  getRemoteDesktopClipboardVersion?(credential: PairedCredential, peer: DevicePeerRouteIdentity,
    request: import("@joko/contracts").RemoteDesktopClipboardVersionRequest,
    signal?: AbortSignal): Promise<import("@joko/contracts").RemoteDesktopClipboardVersionResult>;
  setRemoteDesktopPresentation?(credential: PairedCredential, peer: DevicePeerRouteIdentity, leaseId: string,
    enabled: boolean, signal?: AbortSignal): Promise<RemoteDesktopControlState>;
  sendRemoteDesktopInput?(credential: PairedCredential, peer: DevicePeerRouteIdentity, leaseId: string,
    controlGeneration: bigint, sequence: bigint, events: readonly RemoteDesktopInputEvent[], signal?: AbortSignal): Promise<void>;
  getRemoteDesktopIceConfiguration?(credential: PairedCredential, peer: DevicePeerRouteIdentity, leaseId: string,
    signal?: AbortSignal): Promise<readonly RemoteDesktopIceServer[]>;
  createRemoteDesktopOffer?(credential: PairedCredential, peer: DevicePeerRouteIdentity, leaseId: string,
    attemptId: string, offerSdp: string, settings: RemoteDesktopVideoSettings | undefined,
    cursorOverlay: boolean, signal?: AbortSignal): Promise<RemoteDesktopOfferResult>;
  exchangeRemoteDesktopIce?(credential: PairedCredential, peer: DevicePeerRouteIdentity, leaseId: string,
    attemptId: string, candidates: readonly RemoteDesktopIceCandidate[], after: number,
    signal?: AbortSignal): Promise<RemoteDesktopIceExchangeResult>;
  getRemoteDesktopFrame?(credential: PairedCredential, peer: DevicePeerRouteIdentity, leaseId: string,
    cursorOverlay: boolean, signal?: AbortSignal): Promise<RemoteDesktopFrameResult>;
  listRemoteDesktopDisplayModes?(credential: PairedCredential, peer: DevicePeerRouteIdentity, leaseId: string,
    signal?: AbortSignal): Promise<readonly RemoteDesktopDisplayMode[]>;
  setRemoteDesktopDisplayMode?(credential: PairedCredential, peer: DevicePeerRouteIdentity, leaseId: string,
    controlGeneration: bigint, modeId: string, temporary: boolean, signal?: AbortSignal, control?: boolean): Promise<RemoteDesktopDisplayModeResult>;
  setRemoteDesktopViewerDisplay?(credential: PairedCredential, peer: DevicePeerRouteIdentity, leaseId: string,
    controlGeneration: bigint, width: number, height: number,
    signal?: AbortSignal, control?: boolean): Promise<import("@joko/contracts").RemoteDesktopViewerDisplayResult>;
  restoreRemoteDesktopViewerDisplay?(credential: PairedCredential, peer: DevicePeerRouteIdentity, leaseId: string,
    controlGeneration: bigint, signal?: AbortSignal, control?: boolean): Promise<import("@joko/contracts").RemoteDesktopViewerDisplayResult>;
  performRemoteDesktopSystemAction?(credential: PairedCredential, peer: DevicePeerRouteIdentity, leaseId: string,
    controlGeneration: bigint, action: RemoteDesktopSystemAction, signal?: AbortSignal): Promise<RemoteDesktopSystemAction>;
  openRemoteDesktopSettings?(credential: PairedCredential, peer: DevicePeerRouteIdentity, leaseId: string,
    controlGeneration: bigint, settingsLink: string, signal?: AbortSignal): Promise<string>;
  transferRemoteDesktopClipboardText?(credential: PairedCredential, peer: DevicePeerRouteIdentity,
    transfer: RemoteDesktopClipboardTextRequest, signal?: AbortSignal): Promise<RemoteDesktopClipboardTextResult>;
  transferRemoteDesktopClipboardContent?(credential: PairedCredential, peer: DevicePeerRouteIdentity,
    transfer: RemoteDesktopClipboardContentRequest, signal?: AbortSignal): Promise<RemoteDesktopClipboardContentResult>;
  listPartners(credential: PairedCredential, signal?: AbortSignal): Promise<readonly MobilePartner[]>;
  savedMemoryApi?(credential: PairedCredential, assertCurrent: (signal: AbortSignal) => void):
    import("@joko/contracts").SavedMemoryApi & { settings(signal: AbortSignal): Promise<import("@joko/contracts").MemorySettings> };
  partnerMemoryApi?(credential: PairedCredential, partnerId: string, ownerKey: string,
    assertCurrent: (signal: AbortSignal) => void): PartnerMemoryApi;
  partnerConnectionsApi?(credential: PairedCredential, partnerId: string, ownerKey: string,
    assertCurrent: (signal: AbortSignal) => void): PartnerConnectionsApi;
  partnerSkillsApi?(credential: PairedCredential, partnerId: string, ownerKey: string,
    assertCurrent: (signal: AbortSignal) => void): PartnerSkillsApi;
  partnerAutonomyApi?(credential: PairedCredential, ownerKey: string, newOperationId: () => string, assertCurrent: (signal: AbortSignal) => void): PartnerAutonomyApi;
  partnerGroupApi?(credential: PairedCredential, ownerKey: string, newRequestId: () => string,
    assertCurrent: (signal: AbortSignal) => void): PartnerGroupApi;
  partnerNetworkApi?(credential: PairedCredential, ownerKey: string, assertCurrent: (signal: AbortSignal) => void): MobilePartnerNetworkApi;
  partnerIdentityApi?(credential: PairedCredential, ownerKey: string, assertCurrent: (signal: AbortSignal) => void): MobilePartnerIdentityApi;
  setPartnerPinned?(credential: PairedCredential, partnerId: string, revision: bigint, pinned: boolean, signal: AbortSignal): Promise<void>;
  listPartnerCatalog?(credential: PairedCredential, signal?: AbortSignal): Promise<MobilePartnerCatalog>;
  getPartnerProfileOptions?(credential: PairedCredential, signal?: AbortSignal): Promise<MobilePartnerProfileOptions>;
  listTaskModelGroups?(credential: PairedCredential, signal?: AbortSignal, includeCapacity?: boolean): Promise<MobileTaskModelGroupCatalog | undefined>;
  previewTaskModelGroup?(credential: PairedCredential, choice: MobileTaskModelGroupChoice, hasImages: boolean, signal?: AbortSignal): Promise<MobileTaskModelGroupMedia | undefined>;
  resumePartner?(credential: PairedCredential, partnerId: string, expectedRevision: bigint,
    signal?: AbortSignal): Promise<MobilePartnerDirectoryProfile>;
  updatePartnerProfile?(credential: PairedCredential, partnerId: string, expectedRevision: bigint,
    draft: MobilePartnerProfileDraft, signal?: AbortSignal): Promise<MobilePartnerDirectoryProfile>;
  readPartnerAvatar?(credential: PairedCredential, partner: MobilePartnerAvatarIdentity, signal?: AbortSignal): Promise<string>;
  readPartnerWorkingStatus?(credential: PairedCredential, partnerId: string, status: SessionWorkingStatus,
    locale: MobileSupportedLocale, signal?: AbortSignal): Promise<string | undefined>;
  partnerImportApi?(credential: PairedCredential, ownerKey: string, newRequestId: () => string, assertCurrent: (signal: AbortSignal) => void): PartnerImportApi;
  partnerHomeApi?(credential: PairedCredential, ownerKey: string, assertCurrent: (signal: AbortSignal) => void): PartnerHomeApi;
  getPartnerCreationOptions?(credential: PairedCredential, signal?: AbortSignal): Promise<MobilePartnerCreationOptions>;
  createPartner?(credential: PairedCredential, requestId: string, expectedDirectoryRevision: bigint,
    draft: MobilePartnerCreationDraft, signal?: AbortSignal): Promise<MobilePartnerCreationResult>;
  deletePartner?(credential: PairedCredential, requestId: string, partnerId: string, revision: bigint,
    confirmName: string, keepLocalProject: boolean, signal?: AbortSignal): Promise<PartnerDeletionView>;
  getPartnerDeletion?(credential: PairedCredential, requestId: string, signal?: AbortSignal): Promise<PartnerDeletionResult>;
  getPartnerRestartControls?(credential: PairedCredential, partnerId: string, signal?: AbortSignal): Promise<{ readonly revision: bigint; readonly available: boolean }>;
  restartPartner?(credential: PairedCredential, requestId: string, partnerId: string, revision: bigint, signal?: AbortSignal): Promise<PartnerRestartView>;
  getPartnerRestart?(credential: PairedCredential, requestId: string, signal?: AbortSignal): Promise<PartnerRestartResult>;
  retirePartnerRestart?(credential: PairedCredential, requestId: string, signal?: AbortSignal): Promise<PartnerRestartResult>;
  retryPartnerRestart?(credential: PairedCredential, requestId: string, signal?: AbortSignal): Promise<PartnerRestartView>;
  retirePartnerDeletion?(credential: PairedCredential, requestId: string, signal?: AbortSignal): Promise<PartnerDeletionResult>;
  retryPartnerDeletion?(credential: PairedCredential, requestId: string, signal?: AbortSignal): Promise<PartnerDeletionView>;
  getPartnerCreation?(credential: PairedCredential, requestId: string, signal?: AbortSignal): Promise<MobilePartnerCreationResult>;
  retirePartnerCreation?(credential: PairedCredential, requestId: string, signal?: AbortSignal): Promise<MobilePartnerCreationResult>;
  retryPartnerInitialization?(credential: PairedCredential, partnerId: string, expectedRevision: bigint,
    signal?: AbortSignal): Promise<MobilePartnerDirectoryProfile>;
  acknowledgePartnerReply(credential: PairedCredential, row: ViewedPartnerReply, signal: AbortSignal): Promise<MobilePartnerActivity>;
  listPartnerSessions(credential: PairedCredential, partnerId: string, signal?: AbortSignal): Promise<ListPartnerSessionsResponse>;
  listPartnerTaskOutputs?(credential: PairedCredential, partnerId: string, signal?: AbortSignal): Promise<import("./mobile-partner-task-outputs").MobilePartnerTaskOutputs>;
  controlPartnerSessionTask?(credential: PairedCredential, requestId: string, partnerId: string, partnerRevision: bigint, task: PartnerSessionTaskView,
    action: "pause" | "resume" | "cancel", signal?: AbortSignal): Promise<PartnerSessionTaskView>;
  listExtensions(credential: PairedCredential, signal?: AbortSignal): Promise<MobileExtensionCatalog>;
  browseExtensions(credential: PairedCredential, signal?: AbortSignal): Promise<MobileExtensionCatalog>;
  getExtensionPackagePreview?(credential: PairedCredential, expected: MobileExtension, backendId: string,
    signal?: AbortSignal): Promise<MobileExtensionPackagePreview>;
  getExtension(credential: PairedCredential, extensionId: string, signal?: AbortSignal): Promise<MobileExtension>;
  extensionTaskApi?(credential: PairedCredential): import("@connectrpc/connect").Client<typeof ExtensionTaskService>;
  extensionSettingsApi?(credential: PairedCredential): import("@connectrpc/connect").Client<typeof ExtensionService>;
  extensionOAuthApi?(credential: PairedCredential): import("@connectrpc/connect").Client<typeof ExtensionOAuthService>;
  extensionConnectionsApi?(credential: PairedCredential): import("@connectrpc/connect").Client<typeof ExtensionNetworkService>;
  uploadPrivateExtensionInput?(credential: PairedCredential, ticket: CredentialUploadTicket, value: string, signal: AbortSignal): Promise<string>;
  getExtensionForRuntime(
    credential: PairedCredential,
    extensionId: string,
    sessionId: string,
    signal?: AbortSignal
  ): Promise<MobileExtension>;
  openExtensionMainView(
    credential: PairedCredential,
    extensionId: string,
    expectedRevision: bigint,
    signal?: AbortSignal
  ): Promise<MobileExtensionMainViewSurface>;
  getExtensionMainViewSurface(
    credential: PairedCredential,
    surfaceId: string,
    signal?: AbortSignal,
    keepAlive?: true
  ): Promise<MobileExtensionMainViewSurface>;
  readExtensionMainViewResource(credential: PairedCredential, surface: MobileExtensionMainViewSurface, url: string,
    kind: import("./mobile-extensions").MobileExtensionResourceKind, signal?: AbortSignal, text?: string): Promise<import("./mobile-extensions").MobileExtensionMainViewResource>;
  closeExtensionMainView(
    credential: PairedCredential,
    surfaceId: string,
    signal?: AbortSignal
  ): Promise<boolean>;
  openExtensionLibrary(
    credential: PairedCredential, extensionId: string, expectedRevision: bigint, surfaceId: string, signal?: AbortSignal
  ): Promise<MobileExtensionLibrarySession>;
  callExtensionLibrary(
    credential: PairedCredential, sessionId: string, call: MobileExtensionLibraryCall, signal?: AbortSignal, source?: ExtensionLibraryFileMatch
  ): Promise<MobileExtensionLibraryCallResult>;
  closeExtensionLibrary(credential: PairedCredential, sessionId: string, signal?: AbortSignal): Promise<boolean>;
  getExtensionLibraryOverview(
    credential: PairedCredential,
    extensionId: string,
    expectedRevision: bigint,
    signal?: AbortSignal
  ): Promise<MobileExtensionLibraryOverview>;
  validateExtensionLibraryLocation(
    credential: PairedCredential,
    extensionId: string,
    expectedRevision: bigint,
    candidate: string,
    signal?: AbortSignal
  ): Promise<MobileExtensionLibraryLocationValidation>;
  relocateExtensionLibrary(
    credential: PairedCredential,
    extensionId: string,
    expectedRevision: bigint,
    destination: { readonly kind: "default" } | { readonly kind: "custom"; readonly candidate: string },
    signal?: AbortSignal
  ): Promise<void>;
  rebindExtensionLibrary(
    credential: PairedCredential,
    extensionId: string,
    expectedRevision: bigint,
    candidate: string,
    signal?: AbortSignal
  ): Promise<void>;
  unbindExtensionLibrary(
    credential: PairedCredential,
    extensionId: string,
    expectedRevision: bigint,
    signal?: AbortSignal
  ): Promise<void>;
  repairExtensionLibraryState(credential: PairedCredential, signal?: AbortSignal): Promise<void>;
  repairExtensionLibraryMetadata(
    credential: PairedCredential,
    extensionId: string,
    expectedRevision: bigint,
    signal?: AbortSignal
  ): Promise<void>;
  trashExtensionLibrary(
    credential: PairedCredential,
    extensionId: string,
    expectedRevision: bigint,
    confirmation: string,
    signal?: AbortSignal
  ): Promise<void>;
  listExtensionLibraryTrash(
    credential: PairedCredential,
    extensionId: string,
    signal?: AbortSignal
  ): Promise<readonly MobileExtensionLibraryTrashEntry[]>;
  restoreExtensionLibraryTrash(
    credential: PairedCredential,
    extensionId: string,
    trashId: string,
    confirmation: string,
    destination: "original" | "default",
    signal?: AbortSignal
  ): Promise<void>;
  purgeExtensionLibraryTrash(
    credential: PairedCredential,
    extensionId: string,
    trashId: string,
    confirmation: string,
    signal?: AbortSignal
  ): Promise<void>;
  listExtensionLibraryGrace(
    credential: PairedCredential,
    extensionId: string,
    signal?: AbortSignal
  ): Promise<readonly MobileExtensionLibraryGraceEntry[]>;
  rollbackExtensionLibrary(
    credential: PairedCredential,
    extensionId: string,
    expectedRevision: bigint,
    graceId: string,
    signal?: AbortSignal
  ): Promise<void>;
  uploadExtensionSetupCredential(
    credential: PairedCredential,
    extensionId: string,
    attemptId: string,
    fieldId: string,
    kind: MobileExtensionCredentialKind,
    secret: string,
    signal?: AbortSignal
  ): Promise<string>;
  listPartnerPrivateThreads(credential: PairedCredential, partnerId: string, signal?: AbortSignal): Promise<readonly MobilePrivateThread[]>;
  getPartnerPrivateThread(credential: PairedCredential, partnerId: string, threadId: string, signal?: AbortSignal): Promise<MobilePrivateDetail>;
  markPartnerPrivateThreadRead(credential: PairedCredential, partnerId: string, threadId: string,
    throughSequence: number, maximumSequence: number, signal?: AbortSignal): Promise<MobilePrivateReadState>;
  acknowledgeViewedPartnerPrivateThread?(credential: PairedCredential, row: ViewedPartnerPrivateThread,
    signal: AbortSignal): Promise<MobilePrivateReadState>;
  getMobilePushCapability(origin: string, signal?: AbortSignal, platform?: "ios" | "android" | "android_direct"): Promise<MobilePushCapabilityResult>;
  prepareMobileNotification(credential: PairedCredential, signal: AbortSignal): Promise<void>;
  readMobileNotification(credential: PairedCredential, input: { registrationId: string; channelToken: string; acknowledgedDeliveryId: string },
    signal: AbortSignal): Promise<import("./android-notification-receiver").AndroidNotification | undefined>;
  registerMobilePush(credential: PairedCredential, input: MobilePushRegistrationInput,
    signal?: AbortSignal): Promise<MobilePushRegistrationResult>;
  unregisterMobilePush(origin: string, route: MobilePushRetirementRoute, ticket: MobilePushRevocationTicket, signal?: AbortSignal): Promise<void>;
  readSession(credential: PairedCredential, sessionId: string, signal?: AbortSignal): Promise<Snapshot>;
  readNativeSessionTree(credential: PairedCredential, sessionId: string, signal?: AbortSignal): Promise<NativeSessionTree>;
  previewTaskTagDeletion(credential: PairedCredential, taskTagId: string, signal?: AbortSignal): Promise<TaskTagDeletePreview>;
  readTaskHeaderRole(credential: PairedCredential, sessionId: string, signal?: AbortSignal): Promise<MobileTaskHeaderRole>;
  suggestSessionTitle(credential: PairedCredential, sessionId: string, signal?: AbortSignal): Promise<import("@joko/contracts").SuggestSessionTitleResponse>;
  listBackgroundTasks(credential: PairedCredential, sessionId: string, pageToken?: string, signal?: AbortSignal): Promise<{ tasks: readonly BackgroundTask[]; nextPageToken: string }>;
  readBackgroundTaskOutput?(credential: PairedCredential, sessionId: string, backgroundTaskId: string, signal?: AbortSignal): Promise<import("@joko/contracts").BackgroundTaskOutput>;
  listSubagentRuns(credential: PairedCredential, sessionId: string, pageToken?: string, signal?: AbortSignal): Promise<{ runs: readonly SubagentRun[]; nextPageToken: string }>;
  getSubagentRun(credential: PairedCredential, sessionId: string, runId: string, signal?: AbortSignal): Promise<SubagentRunDetail>;
  listSubagentTranscript(credential: PairedCredential, sessionId: string, runId: string, childId?: string, pageToken?: string, signal?: AbortSignal): Promise<{ entries: readonly SubagentTranscriptEntry[]; nextPageToken: string; tailPageToken: string }>;
  readHistory(credential: PairedCredential, sessionId: string, before?: EventCursor, signal?: AbortSignal): Promise<{ events: Event[]; before?: EventCursor }>;
  readAround(credential: PairedCredential, sessionId: string, eventId: string, signal?: AbortSignal): Promise<Event[]>;
  searchSessionMessages(credential: PairedCredential, query: string, status: SessionMessageSearchSessionStatus, signal?: AbortSignal): Promise<MobileSessionMessageSearchResult>;
  streamOwner(credential: PairedCredential, after: EventCursor, signal: AbortSignal, onReady?: () => void): AsyncIterable<Event>;
  pairedDraft?(credential: PairedCredential, sessionId: string, generation: bigint, signal: AbortSignal): PairedDraftPort;
  newComposerDraft?(credential: PairedCredential, signal: AbortSignal): PairedDraftPort;
  watchPairedDraftPresence?(credential: PairedCredential, onChange: (state: PairedDraftPresenceState) => void, signal: AbortSignal): () => void;
  externalSessionImport?(credential: PairedCredential, signal?: AbortSignal): ExternalSessionImportClient;
  taskArchive?(credential: PairedCredential, signal: AbortSignal, current: () => void): TaskArchivePort;
  streamTaskActivity?(credential: PairedCredential, viewedSessionIds: readonly string[], signal: AbortSignal, protection?: ArchiveProtection): AsyncIterable<import('@joko/contracts').TaskActivityState>;
  listWorkspaceDirectory(credential: PairedCredential, workspaceId: string, parentPath: string, signal?: AbortSignal): Promise<WorkspaceDirectorySnapshot>;
  listWorkspaceChangeSets(credential: PairedCredential, workspaceId: string, sessionId: string, signal?: AbortSignal): Promise<readonly WorkspaceChangeSet[]>;
  previewWorkspaceRewind(credential: PairedCredential, workspaceId: string, changeSetId: string, signal?: AbortSignal,
    messageHistory?: { sessionId: string; sourceMessageId: string; sourceEventId: string; expectedGeneration: bigint }
  ): Promise<WorkspaceRewindPreview & { readonly historyPreview?: WorkspaceRewindPreview }>;
  listWorkspaceFileIndex(credential: PairedCredential, workspaceId: string, signal?: AbortSignal): Promise<WorkspaceFileIndexSnapshot>;
  searchWorkspace(credential: PairedCredential, workspaceId: string, query: string, caseSensitive: boolean, signal?: AbortSignal): Promise<WorkspaceSearchSnapshot>;
  watchWorkspace(credential: PairedCredential, workspaceId: string, signal: AbortSignal): AsyncIterable<WorkspaceFileChange>;
  readWorkspaceFile(credential: PairedCredential, workspaceId: string, relativePath: string, revision: FileRevision, signal?: AbortSignal): Promise<FilePreview>;
  readWorkspaceHtmlSnapshot(credential: PairedCredential, sessionId: string, file: Pick<WorkspaceHtmlReference, "workspaceId" | "relativePath" | "expectedRevision">,
    signal?: AbortSignal, source?: { readonly sessionGeneration: bigint; readonly byteSize: bigint }): Promise<{
      readonly file: WorkspaceHtmlReference; readonly html: string;
    }>;
  materializeWorkspaceFileBlob(credential: PairedCredential, workspaceId: string, relativePath: string, revision: FileRevision, signal?: AbortSignal): Promise<MaterializedWorkspaceBlob>;
  listSessionArtifacts(credential: PairedCredential, sessionId: string, signal?: AbortSignal): Promise<ArtifactCatalogSnapshot>;
  listRuntimeCommands(credential: PairedCredential, sessionId: string, signal?: AbortSignal): Promise<readonly RuntimeCommand[]>;
  listSessionResources(credential: PairedCredential, sessionId: string, signal?: AbortSignal): Promise<readonly SessionResource[]>;
  listArtifactReferenceCatalog(credential: PairedCredential, sessionId: string, generation: bigint, signal?: AbortSignal): Promise<ArtifactCatalogSnapshot>;
  listSchedules(credential: PairedCredential, signal?: AbortSignal, pending?: (ids: readonly string[]) => void): Promise<readonly Schedule[]>;
  reviewProjectAutomations?(credential: PairedCredential, targetId: string, signal?: AbortSignal): Promise<ProjectAutomationPreview>;
  readSchedule(credential: PairedCredential, scheduleId: string, signal?: AbortSignal): Promise<Schedule>;
  listScheduleHistory(credential: PairedCredential, scheduleId: string, pageToken?: string, signal?: AbortSignal): Promise<ScheduleHistoryPage>;
  readSchedulerRuntime(credential: PairedCredential, signal?: AbortSignal): Promise<SchedulerRuntimeSnapshot>;
  probeTargetWorktree(credential: PairedCredential, targetId: string, signal?: AbortSignal, includeSparseProfiles?: boolean): Promise<MobileTargetWorktreeProbe>;
  readSessionArchivePreview(credential: PairedCredential, sessionId: string, signal?: AbortSignal): Promise<SessionArchivePreview>;
  listTargetWorktreeSources(credential: PairedCredential, targetId: string, signal?: AbortSignal): Promise<readonly MobileTargetWorktreeSource[]>;
  watchTargetWorktreeSourcePreference(credential: PairedCredential, targetId: string, initial: import("@joko/connection-transport").WorktreeSourcePreference, signal: AbortSignal): AsyncIterable<import("@joko/connection-transport").WorktreeSourcePreference>;
  setTargetWorktreeSourcePreference(credential: PairedCredential, targetId: string, expectedRevision: string, sourceRef: string | undefined, signal: AbortSignal): Promise<import("@joko/connection-transport").WorktreeSourcePreference>;
  projectCheckout?(credential: PairedCredential, input: Omit<Parameters<typeof projectCheckout>[0], "transport">): ProjectCheckout;
  worktreeBranchRpc?(credential: PairedCredential, targetId: string): MobileBranchRpc;
  downloadBlob(credential: PairedCredential, blob: BlobRef, signal?: AbortSignal): Promise<VerifiedBlobDownload>;
  readCachedBlob?(profile: MobileConnectionProfile, blob: BlobRef, signal?: AbortSignal): Promise<VerifiedBlobDownload | undefined>;
  readCachedImageThumbnail?(profile: MobileConnectionProfile, blob: BlobRef, edge: 256 | 1024, signal?: AbortSignal): Promise<ImageThumbnail | undefined>;
  clearMediaCache?(profileId: string): Promise<void>;
  readImageThumbnail(credential: PairedCredential, blob: BlobRef, edge: 256 | 1024, signal?: AbortSignal): Promise<ImageThumbnail | undefined>;
  authorizeBlobDownload(credential: PairedCredential, blob: BlobRef, signal?: AbortSignal): Promise<AuthorizedBlobDownload>;
  uploadBlob(credential: PairedCredential, source: MobileBlobUploadSource, signal?: AbortSignal): Promise<BlobRef>;
  getVoiceInputCapabilities(credential: PairedCredential, signal?: AbortSignal): Promise<MobileVoiceCapability>;
  getVoiceInputServiceSettings(credential: PairedCredential, signal?: AbortSignal): Promise<VoiceInputServiceSettings>;
  uploadVoiceInputSecret(credential: PairedCredential, secret: string, fallback: boolean, signal?: AbortSignal): Promise<string>;
  testVoiceInputConnection(credential: PairedCredential, signal?: AbortSignal): Promise<TestVoiceInputConnectionResponse>;
  getVoiceInputDictionary(credential: PairedCredential, signal?: AbortSignal): Promise<MobileVoiceDictionarySnapshot>;
  getVoiceInputDictionaryReadOnly(credential: PairedCredential, signal?: AbortSignal): Promise<VoiceDictionaryReadOnlyView>;
  watchVoiceInputDictionaryReadOnly(credential: PairedCredential, signal: AbortSignal): AsyncIterable<VoiceDictionaryReadOnlyView>;
  applyVoiceInputDictionaryLearning(credential: PairedCredential, expectedRevision: bigint, actions: readonly MobileVoiceDictionaryLearningAction[], signal?: AbortSignal): Promise<MobileVoiceDictionarySnapshot>;
  adviseVoiceInputDictionaryEdit(credential: PairedCredential, draft: MobileVoiceDictionaryAdviceDraft,
    signal?: AbortSignal): Promise<{ readonly actions: readonly MobileVoiceDictionaryLearningAction[] }>;
  startVoiceInput(credential: PairedCredential, requestId: string, mimeType: string, locale?: string,
    refinement?: MobileVoiceRefinementContext, signal?: AbortSignal, recognitionContext?: MobileVoiceRecognitionContext): Promise<MobileVoiceSession>;
  appendVoiceAudio(credential: PairedCredential, voiceInputId: string, chunkSequence: bigint, audio: Uint8Array, durationMs: number, voiced: boolean, signal?: AbortSignal): Promise<MobileVoiceSession>;
  stopVoiceInput(credential: PairedCredential, voiceInputId: string, expectedNextChunkSequence: bigint, signal?: AbortSignal): Promise<MobileVoiceSession>;
  cancelVoiceInput(credential: PairedCredential, voiceInputId: string, signal?: AbortSignal): Promise<MobileVoiceSession>;
  getVoiceInputSession(credential: PairedCredential, voiceInputId: string, signal?: AbortSignal): Promise<MobileVoiceSession>;
  prepareTarget(credential: PairedCredential, target: Target, signal?: AbortSignal): Promise<void>;
  projectCreation?(credential: PairedCredential, lifetime: AbortSignal): ProjectCreationClient;
  projectArtwork?(credential: PairedCredential, targetId: string, revision: bigint, online: boolean, signal: AbortSignal): Promise<ProjectArtworkPreview>;
  projectDirectoryReview?(credential: PairedCredential, targetId: string, revision: bigint, signal: AbortSignal): Promise<MobileProjectReview>;
  listProjectDirectories?(credential: PairedCredential, path: string, signal: AbortSignal): Promise<ListProjectDirectoriesResponse>;
  listReviewedSshProjectDirectories?(credential: PairedCredential, targetId: string, revision: bigint,
    review: MobileProjectReview, path: string, signal: AbortSignal): Promise<ListReviewedSshProjectDirectoriesResponse>;
  submit(credential: PairedCredential, operationId: string, mutation: OperationMutation, signal?: AbortSignal): Promise<Operation>;
  cancelSessionCreation?(credential: PairedCredential, operationId: string, mutation: OperationMutation, signal?: AbortSignal): Promise<Operation>;
  waitOperation(credential: PairedCredential, operationId: string, signal?: AbortSignal): Promise<Operation>;
  getOperation(credential: PairedCredential, operationId: string, signal?: AbortSignal): Promise<Operation | undefined>;
}

export interface WorkspaceDirectorySnapshot {
  readonly entries: readonly WorkspaceEntry[];
  readonly revision: string;
}

export interface WorkspaceFileIndexSnapshot {
  readonly paths: readonly string[];
  readonly revision: string;
  readonly truncated: boolean;
}

export interface WorkspaceSearchSnapshot {
  readonly matches: readonly WorkspaceSearchMatch[];
  readonly revision: string;
  readonly truncated: boolean;
  readonly totalFiles: number;
}

export interface ArtifactCatalogSnapshot {
  readonly artifacts: readonly Artifact[];
  readonly revision: string;
}

export interface ScheduleHistoryPage {
  readonly history: readonly ScheduleRunHistory[];
  readonly nextPageToken: string;
  readonly totalSize: number;
}

export interface MobileTargetWorktreeProbe {
  readonly repositoryRoot?: string;
  readonly sourcePreference?: import("@joko/connection-transport").WorktreeSourcePreference;
  readonly checkoutDefault?: import("@joko/connection-transport").CheckoutDefault;
  readonly onDemandAvailable?: boolean;
  readonly sparseProfiles?: WorktreeSparseCatalog;
  readonly targetId: string;
  readonly eligibility: "eligible" | "notGitRepository" | "alreadyLinked" | "gitNotFound" | "unsafe" | "unavailable";
  readonly canRefreshRemote: boolean;
}

export interface MobileTargetWorktreeSource {
  readonly ref: string;
  readonly commit: string;
  readonly displayName: string;
  readonly remote: boolean;
  readonly current: boolean;
}

export interface VerifiedBlobDownload {
  readonly bytes: Uint8Array;
  readonly mediaType: string;
}

export interface MaterializedWorkspaceBlob {
  readonly entry: WorkspaceEntry;
  readonly blob: BlobRef;
}

export interface AuthorizedBlobDownload {
  readonly endpointPublicKey?: string;
  readonly transportKind?: EndpointTransportKind;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly blobId: string;
  readonly fileName: string;
  readonly mediaType: string;
  readonly byteSize: number;
  readonly sha256Hex: string;
}

export interface MobileBlobUploadSource {
  readonly uri: string;
  readonly fileName: string;
  readonly mediaType: string;
  readonly byteSize: number;
  readonly sha256Hex: string;
}

export type MobileNativeBlobUploader = (
  endpoint: string,
  sourceUri: string,
  headers: Readonly<Record<string, string>>,
  signal?: AbortSignal
) => Promise<{ readonly status: number; readonly body?: string }>;

export interface SessionMessageSearchPage {
  readonly matches: readonly SessionMessageSearchMatch[];
  readonly nextPageToken: string;
  readonly totalSize: bigint;
  readonly poolCapped?: boolean;
  readonly vectorUsed?: boolean;
  readonly querySyntaxVersion?: number;
}

export interface MobileSessionMessageSearchResult {
  readonly matches: readonly SessionMessageSearchMatch[];
  readonly poolCapped: boolean;
  readonly vectorUsed: boolean;
  readonly querySyntaxVersion: number;
}

function checkedWakeReceipt(targetDeviceId: string, result: WakeDevicePeerResponse): WakeDevicePeerResponse {
  if (result.targetDeviceId !== targetDeviceId || result.status === DevicePeerWakeStatus.UNSPECIFIED
    || (result.status === DevicePeerWakeStatus.SENT) !== (result.packetsSent > 0)) {
    throw new Error("The node returned an invalid wake receipt.");
  }
  return result;
}

const MESSAGE_SEARCH_PAGE_SIZE = 100;
export const MESSAGE_SEARCH_MAX_PAGES = 5;
const WORKSPACE_PAGE_SIZE = 500;
const SCHEDULE_PAGE_SIZE = 100;
const SCHEDULE_HISTORY_PAGE_SIZE = 50;
export const MOBILE_BLOB_PREVIEW_MAXIMUM_BYTES = 32 * 1024 * 1024;
export const MOBILE_FILE_SHARE_MAXIMUM_BYTES = 256 * 1024 * 1024;

interface WorkspaceDirectoryPage {
  readonly entries: readonly WorkspaceEntry[];
  readonly nextPageToken: string;
  readonly totalSize: bigint;
  readonly revision: string;
}

interface WorkspaceSearchPage {
  readonly matches: readonly WorkspaceSearchMatch[];
  readonly nextPageToken: string;
  readonly totalSize: bigint;
  readonly revision: string;
  readonly truncated: boolean;
  readonly totalFiles: bigint;
}

interface ArtifactPage {
  readonly artifacts: readonly Artifact[];
  readonly nextPageToken: string;
  readonly totalSize: bigint;
  readonly revision: string;
}

interface ScheduleCatalogPage {
  readonly schedules: readonly Schedule[];
  readonly nextPageToken: string;
  readonly totalSize: bigint;
}

interface TargetWorktreeSourcePage {
  readonly sources: readonly MobileTargetWorktreeSource[];
  readonly nextPageToken: string;
  readonly totalSize: bigint;
}

function validSchedulePageToken(value: string): boolean {
  return value.length <= 4_096 && !/[\u0000-\u001f\u007f]/u.test(value);
}

function mobileWorktreeEligibility(value: WorktreeEligibility): MobileTargetWorktreeProbe["eligibility"] {
  if (value === WorktreeEligibility.ELIGIBLE) return "eligible";
  if (value === WorktreeEligibility.NOT_GIT_REPOSITORY) return "notGitRepository";
  if (value === WorktreeEligibility.ALREADY_LINKED) return "alreadyLinked";
  if (value === WorktreeEligibility.GIT_NOT_FOUND) return "gitNotFound";
  if (value === WorktreeEligibility.UNSAFE) return "unsafe";
  if (value === WorktreeEligibility.UNAVAILABLE) return "unavailable";
  throw new Error("The Joko node returned an unspecified Worktree eligibility.");
}

export async function collectNativeSessionPages(
  readPage: (pageToken: string) => Promise<DiscoverNativeSessionsResponse>, signal: AbortSignal
): Promise<readonly NativeSessionCandidate[]> {
  const rows: NativeSessionCandidate[] = [];
  const references = new Set<string>();
  const tokens = new Set<string>();
  let token = "";
  let total: bigint | undefined;
  for (let page = 0; page < 100; page++) {
    signal.throwIfAborted();
    const response = await readPage(token);
    signal.throwIfAborted();
    const size = response.page?.totalSize;
    if (size === undefined || size < 0n || size > 50_000n || response.sessions.length > 500 || total !== undefined && size !== total) {
      throw new Error("The native session list changed. Reload the project’s sessions.");
    }
    total = size;
    for (const row of response.sessions) {
      if (!row.nativeReference || references.has(row.nativeReference)) throw new Error("Ambiguous native session reference.");
      references.add(row.nativeReference);
      rows.push(row);
    }
    token = response.page!.nextPageToken;
    if (!token && BigInt(rows.length) === total) return rows;
    if (!token || !response.sessions.length || tokens.has(token) || BigInt(rows.length) >= total) {
      throw new Error("The node returned an inconsistent native session page.");
    }
    tokens.add(token);
  }
  throw new Error("Native session discovery exceeded the page limit.");
}

export async function collectSchedulePages(
  readPage: (pageToken: string) => Promise<ScheduleCatalogPage>
): Promise<readonly Schedule[]> {
  const schedules: Schedule[] = [];
  const identities = new Set<string>();
  const pageTokens = new Set<string>();
  let pageToken = "";
  let totalSize: bigint | undefined;
  while (true) {
    const page = await readPage(pageToken);
    if (page.totalSize < 0n || page.totalSize > 10_000n || page.schedules.length > SCHEDULE_PAGE_SIZE
      || !validSchedulePageToken(page.nextPageToken)) {
      throw new Error("The Joko node returned invalid Automation catalog metadata.");
    }
    if (totalSize === undefined) totalSize = page.totalSize;
    else if (page.totalSize !== totalSize) throw new Error("The Automation catalog changed while paging.");
    for (const schedule of page.schedules) {
      if (!schedule.scheduleId || identities.has(schedule.scheduleId)) {
        throw new Error("The Joko node returned a duplicate or missing Automation Schedule identity.");
      }
      identities.add(schedule.scheduleId);
      schedules.push(schedule);
    }
    if (!page.nextPageToken) {
      if (BigInt(schedules.length) !== totalSize) throw new Error("The Joko node returned an incomplete Automation catalog.");
      return schedules;
    }
    if (page.schedules.length === 0 || page.nextPageToken === pageToken || pageTokens.has(page.nextPageToken)
      || pageTokens.size >= 10_000) {
      throw new Error("The Joko node returned a cyclic Automation catalog page token.");
    }
    pageTokens.add(page.nextPageToken);
    pageToken = page.nextPageToken;
  }
}

export async function collectTargetWorktreeSourcePages(
  readPage: (pageToken: string) => Promise<TargetWorktreeSourcePage>
): Promise<readonly MobileTargetWorktreeSource[]> {
  const sources: MobileTargetWorktreeSource[] = [];
  const refs = new Set<string>();
  const pageTokens = new Set<string>();
  let pageToken = "";
  let totalSize: bigint | undefined;
  while (true) {
    const page = await readPage(pageToken);
    if (page.totalSize < 0n || page.totalSize > 10_000n || page.sources.length > WORKSPACE_PAGE_SIZE
      || !validSchedulePageToken(page.nextPageToken)) {
      throw new Error("The Joko node returned invalid Worktree source metadata.");
    }
    if (totalSize === undefined) totalSize = page.totalSize;
    else if (totalSize !== page.totalSize) throw new Error("The Worktree source catalog changed while paging.");
    for (const source of page.sources) {
      if (!validCatalogIdentity(source.ref, 4_096) || !validCatalogIdentity(source.commit, 512)
        || !validCatalogLabel(source.displayName) || refs.has(source.ref)) {
        throw new Error("The Joko node returned a duplicate or invalid Worktree source.");
      }
      refs.add(source.ref);
      sources.push(source);
    }
    if (page.nextPageToken === "") {
      if (BigInt(sources.length) !== totalSize) throw new Error("The Joko node returned an incomplete Worktree source catalog.");
      return sources;
    }
    if (page.sources.length === 0 || page.nextPageToken === pageToken || pageTokens.has(page.nextPageToken)
      || pageTokens.size >= 10_000) {
      throw new Error("The Joko node returned a cyclic Worktree source page token.");
    }
    pageTokens.add(page.nextPageToken);
    pageToken = page.nextPageToken;
  }
}

export async function collectWorkspaceChangeSetPages(workspaceId: string, sessionId: string,
  readPage: (pageToken: string) => Promise<{ readonly changeSets: readonly WorkspaceChangeSet[]; readonly nextPageToken: string; readonly totalSize: bigint }>
): Promise<readonly WorkspaceChangeSet[]> {
  const values: WorkspaceChangeSet[] = []; const identities = new Set<string>(); const tokens = new Set<string>();
  let token = ""; let total: bigint | undefined;
  for (let index = 0; index < 256; index++) {
    const page = await readPage(token);
    if (page.totalSize < 0n || page.totalSize > 30_000n || page.changeSets.length > WORKSPACE_PAGE_SIZE
      || !validSchedulePageToken(page.nextPageToken) || total !== undefined && page.totalSize !== total) {
      throw new Error("The Joko node returned invalid or changing Workspace checkpoint metadata.");
    }
    total = page.totalSize;
    for (const value of page.changeSets) {
      if (!validCatalogIdentity(value.changeSetId) || identities.has(value.changeSetId)
        || value.workspaceId !== workspaceId || value.sessionId !== sessionId || !value.capturedAt
        || value.capturedAt.seconds < 0n || value.capturedAt.nanos < 0 || value.capturedAt.nanos >= 1_000_000_000) {
        throw new Error("The Joko node returned a duplicate or foreign Workspace checkpoint.");
      }
      identities.add(value.changeSetId); values.push(value);
    }
    if (!page.nextPageToken) {
      if (BigInt(values.length) !== total) throw new Error("The Workspace checkpoint catalog is incomplete.");
      return values;
    }
    if (!page.changeSets.length || page.nextPageToken === token || tokens.has(page.nextPageToken)) {
      throw new Error("The Workspace checkpoint catalog has a cyclic page token.");
    }
    tokens.add(page.nextPageToken); token = page.nextPageToken;
  }
  throw new Error("The Workspace checkpoint catalog exceeds the safe paging limit.");
}

export function validateScheduleHistoryPage(
  scheduleId: string,
  requestedPageToken: string,
  page: { readonly history: readonly ScheduleRunHistory[]; readonly nextPageToken: string; readonly totalSize: bigint }
): ScheduleHistoryPage {
  if (!scheduleId || !validSchedulePageToken(requestedPageToken) || !validSchedulePageToken(page.nextPageToken)
    || page.totalSize < 0n || page.totalSize > 100_000n
    || page.history.length > SCHEDULE_HISTORY_PAGE_SIZE
    || page.nextPageToken !== "" && (page.nextPageToken === requestedPageToken || page.history.length === 0)) {
    throw new Error("The Joko node returned invalid Automation history page metadata.");
  }
  const triggers = new Set<string>();
  for (const run of page.history) {
    if (!run.triggerId || triggers.has(run.triggerId)) {
      throw new Error("The Joko node returned a duplicate or missing Automation run identity.");
    }
    triggers.add(run.triggerId);
  }
  if (requestedPageToken === "" && page.nextPageToken === "" && BigInt(page.history.length) !== page.totalSize) {
    throw new Error("The Joko node returned an incomplete Automation history.");
  }
  return { history: page.history, nextPageToken: page.nextPageToken, totalSize: safeResultCount(page.totalSize, "Automation history") };
}

export async function collectSessionMessageSearchPages(
  readPage: (pageToken: string) => Promise<SessionMessageSearchPage>,
  query = "",
  maxPages = MESSAGE_SEARCH_MAX_PAGES
): Promise<MobileSessionMessageSearchResult> {
  const matches: SessionMessageSearchMatch[] = [];
  const pageTokens = new Set<string>();
  let pageToken = "";
  let totalSize: bigint | undefined;
  let pageCount = 0n;
  let rawCount = 0n;
  let poolCapped = false;
  let vectorUsed = false;
  let querySyntaxVersion: number | undefined;
  while (true) {
    const page = await readPage(pageToken);
    pageCount += 1n;
    if (page.totalSize < 0n) throw new Error("The Joko node returned an invalid message-search result count.");
    if (totalSize === undefined) totalSize = page.totalSize;
    else if (page.totalSize !== totalSize) throw new Error("The Joko message-search result count changed while paging.");
    rawCount += BigInt(page.matches.length);
    const pageSyntaxVersion = page.querySyntaxVersion ?? 0;
    querySyntaxVersion = querySyntaxVersion === undefined
      ? pageSyntaxVersion
      : Math.min(querySyntaxVersion, pageSyntaxVersion);
    const checked = enforceExplicitMessageSearchMatches({
      matches: page.matches,
      poolCapped: page.poolCapped ?? false,
      vectorUsed: page.vectorUsed ?? false,
      querySyntaxVersion: pageSyntaxVersion
    }, query);
    matches.push(...checked.matches);
    poolCapped ||= checked.poolCapped;
    vectorUsed ||= checked.vectorUsed;
    if (!page.nextPageToken) {
      if (rawCount !== totalSize) {
        throw new Error("The Joko node returned an incomplete message-search result set.");
      }
      return {
        matches,
        poolCapped,
        vectorUsed,
        querySyntaxVersion: querySyntaxVersion ?? 0
      };
    }
    const expectedPages = (totalSize + BigInt(MESSAGE_SEARCH_PAGE_SIZE) - 1n) / BigInt(MESSAGE_SEARCH_PAGE_SIZE);
    if (page.matches.length === 0 || pageCount >= expectedPages || page.nextPageToken === pageToken || pageTokens.has(page.nextPageToken)) {
      throw new Error("The Joko node returned an invalid message-search page sequence.");
    }
    if (pageCount >= BigInt(maxPages)) {
      return {
        matches,
        poolCapped: true,
        vectorUsed,
        querySyntaxVersion: querySyntaxVersion ?? 0
      };
    }
    pageTokens.add(page.nextPageToken);
    pageToken = page.nextPageToken;
  }
}

export async function collectWorkspaceDirectoryPages(
  workspaceId: string,
  parentPath: string,
  readPage: (pageToken: string) => Promise<WorkspaceDirectoryPage>
): Promise<WorkspaceDirectorySnapshot> {
  const canonicalParent = canonicalWorkspacePath(parentPath, true);
  const pages = await collectStablePages(readPage, "workspace directory", (page) => page.entries);
  const seen = new Set<string>();
  for (const entry of pages.values) {
    const path = canonicalWorkspacePath(entry.relativePath);
    if (entry.workspaceId !== workspaceId || workspaceParentPath(path) !== canonicalParent || seen.has(path)) {
      throw new Error("The Joko node returned an invalid workspace directory.");
    }
    seen.add(path);
    if (entry.kind !== FileKind.DIRECTORY && !entry.revision?.opaqueRevision) {
      throw new Error("The Joko node returned an unfenced workspace file.");
    }
  }
  return { entries: pages.values, revision: pages.revision };
}

export async function collectWorkspaceSearchPages(
  workspaceId: string,
  readPage: (pageToken: string) => Promise<WorkspaceSearchPage>
): Promise<WorkspaceSearchSnapshot> {
  if (!workspaceId) throw new Error("A current Workspace is required.");
  const matches: WorkspaceSearchMatch[] = [];
  const tokens = new Set<string>();
  const entryRevisions = new Map<string, string>();
  let pageToken = "";
  let revision: string | undefined;
  let totalSize: bigint | undefined;
  let totalFiles: bigint | undefined;
  while (true) {
    const page = await readPage(pageToken);
    if (!page.revision || page.totalSize < 0n || page.totalFiles < 0n) {
      throw new Error("The Joko node returned invalid workspace-search metadata.");
    }
    if (revision === undefined) {
      revision = page.revision;
      totalSize = page.totalSize;
      totalFiles = page.totalFiles;
    } else if (revision !== page.revision || totalSize !== page.totalSize || totalFiles !== page.totalFiles) {
      throw new Error("Workspace search results changed while paging.");
    }
    for (const match of page.matches) {
      const path = canonicalWorkspacePath(match.relativePath);
      if (!match.revision?.opaqueRevision) throw new Error("The Joko node returned an unfenced workspace-search match.");
      if (match.entryRevision !== undefined) {
        const observed = workspaceEntryRevisionKey(match.entryRevision);
        const prior = entryRevisions.get(path);
        if (prior !== undefined && prior !== observed) throw new Error("A workspace file changed while search results were paging.");
        entryRevisions.set(path, observed);
      }
      matches.push(match);
    }
    if (!page.nextPageToken) {
      if (BigInt(matches.length) !== totalSize) throw new Error("The Joko node returned an incomplete workspace-search result set.");
      return {
        matches,
        revision,
        // Earlier pages also set this flag when more matches fit on a later page.
        truncated: page.truncated,
        totalFiles: safeResultCount(page.totalFiles, "workspace-search file")
      };
    }
    if (page.nextPageToken === pageToken || tokens.has(page.nextPageToken)) {
      throw new Error("The Joko node returned a cyclic workspace-search page token.");
    }
    tokens.add(page.nextPageToken);
    pageToken = page.nextPageToken;
    if (tokens.size > 10_000) throw new Error("Workspace search exceeded the supported page count.");
  }
}

export async function collectArtifactPages(
  sessionId: string,
  readPage: (pageToken: string) => Promise<ArtifactPage>
): Promise<ArtifactCatalogSnapshot> {
  const pages = await collectStablePages(readPage, "Artifact catalog", (page) => page.artifacts);
  const ids = new Set<string>();
  // The server revision fences pages within this read. Between reads, Files
  // owns the ordered projection of this task's Artifacts.
  const revision = sha256.create().update(new TextEncoder().encode(sessionId + "\u0000"));
  for (const artifact of pages.values) {
    if (!artifact.artifactId || artifact.sessionId !== sessionId || ids.has(artifact.artifactId)) {
      throw new Error("The Joko node returned an invalid Artifact catalog.");
    }
    ids.add(artifact.artifactId);
    revision.update(sizeDelimitedEncode(ArtifactSchema, artifact, { writeUnknownFields: false }));
  }
  return { artifacts: pages.values, revision: "sha256:" + bytesToHex(revision.digest()) };
}

export function assertSessionResourceCatalog(
  sessionId: string,
  resources: readonly SessionResource[]
): readonly SessionResource[] {
  if (!validCatalogIdentity(sessionId, 1_024)) throw new Error("A current task is required for its Resource catalog.");
  const ids = new Set<string>();
  for (const resource of resources) {
    if (resource.sessionId !== sessionId
      || !validCatalogIdentity(resource.resourceId)
      || ids.has(resource.resourceId)
      || !validCatalogLabel(resource.name)
      || !validCatalogIdentity(resource.discoveredRevision)
      || resource.resourceVersion < 1n
      || resource.runtimeGeneration < 1n
      || ![ResourceKind.EXTENSION, ResourceKind.SKILL, ResourceKind.PROMPT_TEMPLATE, ResourceKind.PACKAGE].includes(resource.kind)) {
      throw new Error("The Joko node returned an invalid task Resource catalog.");
    }
    ids.add(resource.resourceId);
  }
  return resources;
}

export async function collectArtifactReferencePages(
  readPage: (pageToken: string) => Promise<ArtifactPage>,
  now = Date.now()
): Promise<ArtifactCatalogSnapshot> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const pages = await collectStablePages(readPage, "Artifact reference catalog", (page) => page.artifacts);
      const identities = new Set<string>();
      const artifacts: Artifact[] = [];
      for (const artifact of pages.values) {
        const identity = `${artifact.sessionId}\u0000${artifact.artifactId}`;
        const blob = artifact.blob;
        const createdAt = safeCatalogTimestamp(artifact.createdAt);
        const expiresAt = artifact.expiresAt === undefined ? undefined : safeCatalogTimestamp(artifact.expiresAt);
        if (!validCatalogIdentity(artifact.sessionId, 1_024)
          || !validCatalogIdentity(artifact.artifactId)
          || identities.has(identity)
          || !artifactReferenceKind(artifact.kind)
          || !blob
          || !validCatalogIdentity(blob.blobId)
          || !/^[a-f0-9]{64}$/u.test(blob.sha256Hex)
          || blob.byteSize < 0n || blob.byteSize > BigInt(Number.MAX_SAFE_INTEGER)
          || !validCatalogLabel(blob.mediaType)
          || !validCatalogLabel(artifact.title || blob.fileName)
          || createdAt === undefined
          || artifact.expiresAt !== undefined && expiresAt === undefined) {
          throw new Error("The Joko node returned an invalid Artifact reference catalog identity.");
        }
        identities.add(identity);
        if (expiresAt === undefined || expiresAt > now) artifacts.push(artifact);
      }
      return { artifacts, revision: pages.revision };
    } catch (error) {
      const drift = error instanceof Error && error.message === "Artifact reference catalog changed while paging.";
      if (attempt === 0 && drift) continue;
      throw error;
    }
  }
  throw new Error("The Artifact reference catalog changed repeatedly while it was loading.");
}

export function assertWorkspaceFilePreview(
  workspaceId: string,
  relativePath: string,
  revision: FileRevision,
  preview: FilePreview | undefined
): FilePreview {
  const path = canonicalWorkspacePath(relativePath);
  if (!workspaceId || !revision.opaqueRevision || !preview?.entry
    || preview.entry.workspaceId !== workspaceId || preview.entry.relativePath !== path
    || !preview.entry.revision?.opaqueRevision
    || !acceptedWorkspacePreviewRevision(revision, preview.entry.revision)) {
    throw new Error("The Joko node returned a mismatched workspace file preview.");
  }
  return preview;
}

export function assertMaterializedWorkspaceBlob(
  workspaceId: string,
  relativePath: string,
  revision: FileRevision,
  preview: FilePreview | undefined
): MaterializedWorkspaceBlob {
  const exact = assertWorkspaceFilePreview(workspaceId, relativePath, revision, preview);
  const entry = exact.entry;
  const blob = exact.content.case === "image"
    ? exact.content.value.blob
    : exact.content.case === "blob"
      ? exact.content.value
      : undefined;
  const mediaType = normalizeMediaType(entry?.mediaType ?? "") || "application/octet-stream";
  const filePath = canonicalWorkspacePath(relativePath);
  const fileName = filePath.slice(filePath.lastIndexOf("/") + 1);
  if (!entry || entry.kind !== FileKind.REGULAR || exact.truncated || !entry.revision
    || !blob?.blobId || !/^[0-9a-f]{64}$/u.test(blob.sha256Hex)
    || blob.fileName !== fileName
    || blob.byteSize < 0n || blob.byteSize > BigInt(MOBILE_FILE_SHARE_MAXIMUM_BYTES)
    || entry.revision.byteSize !== blob.byteSize || entry.revision.sha256Hex !== blob.sha256Hex
    || entry.revision.opaqueRevision !== `sha256:${blob.sha256Hex}:${blob.byteSize.toString(10)}`
    || normalizeMediaType(blob.mediaType) !== mediaType) {
    throw new Error("The Joko node returned a mismatched complete Workspace Blob.");
  }
  return { entry, blob };
}

function acceptedWorkspacePreviewRevision(expected: FileRevision, actual: FileRevision): boolean {
  if (workspaceEntryRevisionKey(actual) === workspaceEntryRevisionKey(expected)) return true;
  if (expected.opaqueRevision.startsWith("sha256:") || !actual.opaqueRevision.startsWith("sha256:")
    || !/^[0-9a-f]{64}$/u.test(actual.sha256Hex)) return false;
  if (actual.opaqueRevision !== `sha256:${actual.sha256Hex}:${actual.byteSize.toString(10)}`) return false;
  if (expected.sha256Hex !== "" && expected.sha256Hex !== actual.sha256Hex) return false;
  if (expected.byteSize !== 0n && expected.byteSize !== actual.byteSize) return false;
  if (expected.modifiedAt !== undefined) {
    if (actual.modifiedAt === undefined || expected.modifiedAt.seconds !== actual.modifiedAt.seconds
      || expected.modifiedAt.nanos !== actual.modifiedAt.nanos) return false;
  }
  return true;
}

export async function downloadVerifiedBlob(
  credential: Pick<PairedCredential, "origin" | "authKey" | "endpointPublicKey" | "transportKind">,
  blob: BlobRef,
  ticket: BlobTransferTicket | undefined,
  signal?: AbortSignal,
  fetcher?: typeof fetch,
  digestBytes: (bytes: Uint8Array) => Promise<string> = mobileBlobSha256
): Promise<VerifiedBlobDownload> {
  signal?.throwIfAborted();
  assertDownloadBlob(blob);
  if (!ticket?.ticketId || ticket.direction !== TransferDirection.DOWNLOAD || ticket.blobId !== blob.blobId) {
    throw new Error("The Joko node returned a mismatched Blob download ticket.");
  }
  if (ticket.maximumBytes !== blob.byteSize || normalizeMediaType(ticket.requiredMediaType) !== normalizeMediaType(blob.mediaType)) {
    throw new Error("The Joko node returned a Blob ticket with mismatched limits or media type.");
  }
  if (ticket.expiresAt && Number(ticket.expiresAt.seconds) * 1_000 <= Date.now()) {
    throw new Error("The Joko node returned an expired Blob download ticket.");
  }
  const endpoint = authorizedBlobEndpoint(credential.origin, ticket.relativeEndpoint);
  const response = await (fetcher ?? createConnectionFetch(credential))(endpoint, {
    headers: { authorization: `Bearer ${credential.authKey}` },
    cache: "no-store",
    redirect: "error",
    signal
  });
  signal?.throwIfAborted();
  if (!response.ok) { await response.body?.cancel().catch(() => undefined); throw new Error(`Blob download failed (${response.status}).`); }
  const declaredLength = response.headers.get("content-length")?.trim();
  if (!declaredLength || !/^(0|[1-9][0-9]*)$/u.test(declaredLength) || BigInt(declaredLength) !== blob.byteSize) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("The Blob response length did not match its authenticated metadata.");
  }
  if (normalizeMediaType(response.headers.get("content-type") ?? "") !== normalizeMediaType(blob.mediaType)) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("The Blob response media type did not match its authenticated metadata.");
  }
  const reader = response.body?.getReader();
  if (!reader && blob.byteSize !== 0n) throw new Error("A streaming Blob response is required on this device.");
  const bytes = new Uint8Array(Number(blob.byteSize));
  let byteSize = 0;
  const onAbort = (): void => { void reader?.cancel().catch(() => undefined); };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    while (reader) {
      signal?.throwIfAborted();
      const next = await reader.read();
      signal?.throwIfAborted();
      if (next.done) break;
      if (!(next.value instanceof Uint8Array) || byteSize + next.value.byteLength > bytes.byteLength) {
        throw new Error("The Blob response exceeded its authenticated size.");
      }
      bytes.set(next.value, byteSize);
      byteSize += next.value.byteLength;
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await reader?.cancel().catch(() => undefined);
    reader?.releaseLock();
  }
  signal?.throwIfAborted();
  if (BigInt(byteSize) !== blob.byteSize || BigInt(byteSize) > ticket.maximumBytes) {
    throw new Error("The Blob response size did not match its authenticated metadata.");
  }
  if (await digestBytes(bytes) !== blob.sha256Hex) {
    throw new Error("The Blob response failed SHA-256 verification.");
  }
  signal?.throwIfAborted();
  return { bytes, mediaType: normalizeMediaType(blob.mediaType) };
}

export function authorizeVerifiedBlobDownload(
  credential: Pick<PairedCredential, "origin" | "authKey" | "endpointPublicKey" | "transportKind">,
  blob: BlobRef,
  ticket: BlobTransferTicket | undefined
): AuthorizedBlobDownload {
  assertShareBlob(blob);
  if (!ticket?.ticketId || ticket.direction !== TransferDirection.DOWNLOAD || ticket.blobId !== blob.blobId) {
    throw new Error("The Joko node returned a mismatched Blob download ticket.");
  }
  const mediaType = normalizeMediaType(blob.mediaType);
  if (ticket.maximumBytes !== blob.byteSize || normalizeMediaType(ticket.requiredMediaType) !== mediaType) {
    throw new Error("The Joko node returned a Blob ticket with mismatched limits or media type.");
  }
  if (ticket.expiresAt && Number(ticket.expiresAt.seconds) * 1_000 <= Date.now()) {
    throw new Error("The Joko node returned an expired Blob download ticket.");
  }
  return {
    url: authorizedBlobEndpoint(credential.origin, ticket.relativeEndpoint),
    ...(credential.endpointPublicKey === undefined ? {} : { endpointPublicKey: credential.endpointPublicKey }),
    ...(credential.transportKind === undefined ? {} : { transportKind: credential.transportKind }),
    headers: { authorization: `Bearer ${credential.authKey}` },
    blobId: blob.blobId,
    fileName: blob.fileName,
    mediaType,
    byteSize: Number(blob.byteSize),
    sha256Hex: blob.sha256Hex
  };
}

export async function uploadVerifiedBlob(
  credential: Pick<PairedCredential, "origin" | "authKey" | "endpointPublicKey" | "transportKind">,
  source: MobileBlobUploadSource,
  pending: PendingBlobUpload | undefined,
  complete: (uploadId: string, signal?: AbortSignal) => Promise<BlobRef | undefined>,
  signal?: AbortSignal,
  uploader?: MobileNativeBlobUploader
): Promise<BlobRef> {
  signal?.throwIfAborted();
  const exact = assertBlobUploadSource(source);
  const ticket = pending?.ticket;
  if (!validBlobTransferIdentity(pending?.uploadId) || !validBlobTransferIdentity(ticket?.ticketId)
    || ticket.blobId !== ""
    || ticket.direction !== TransferDirection.UPLOAD
    || pending.expectedSha256Hex !== exact.sha256Hex
    || pending.expectedByteSize !== BigInt(exact.byteSize)
    || ticket.maximumBytes !== BigInt(exact.byteSize)
    || normalizeMediaType(ticket.requiredMediaType) !== exact.mediaType) {
    throw new Error("The Joko node returned a mismatched Blob upload ticket.");
  }
  if (ticket.expiresAt && Number(ticket.expiresAt.seconds) * 1_000 <= Date.now()) {
    throw new Error("The Joko node returned an expired Blob upload ticket.");
  }
  const endpoint = authorizedBlobEndpoint(credential.origin, ticket.relativeEndpoint);
  const headers = {
    authorization: `Bearer ${credential.authKey}`,
    "content-type": "application/octet-stream"
  };
  const response = uploader
    ? await uploader(endpoint, exact.uri, headers, signal)
    : await uploadNativeBlobFile(endpoint, exact, headers, signal, createConnectionFetch(credential));
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(response.status) || response.status < 200 || response.status >= 300) {
    throw new Error(`Attachment upload failed (${response.status || "unknown"}).`);
  }
  const blob = await complete(pending.uploadId, signal);
  signal?.throwIfAborted();
  if (!blob?.blobId || blob.fileName !== exact.fileName
    || normalizeMediaType(blob.mediaType) !== exact.mediaType
    || blob.byteSize !== BigInt(exact.byteSize) || blob.sha256Hex !== exact.sha256Hex
    || blob.disposition !== BlobDisposition.ATTACHMENT) {
    throw new Error("The Joko node committed a mismatched attachment Blob.");
  }
  return blob;
}

function authorizedBlobEndpoint(origin: string, relativeEndpoint: string): string {
  if (!relativeEndpoint.startsWith("/") || relativeEndpoint.startsWith("//") || relativeEndpoint.includes("\\")
    || relativeEndpoint.includes("?") || relativeEndpoint.includes("#")) {
    throw new Error("The Joko node returned a non-root-relative Blob endpoint.");
  }
  const base = new URL(normalizeNodeOrigin(origin));
  const endpoint = new URL(relativeEndpoint, base);
  if (endpoint.origin !== base.origin || endpoint.pathname !== relativeEndpoint) {
    throw new Error("The Joko node returned a cross-origin Blob endpoint.");
  }
  return endpoint.toString();
}

function authorizedExtensionCredentialEndpoint(origin: string, relativeEndpoint: string): string {
  if (!relativeEndpoint.startsWith("/") || relativeEndpoint.startsWith("//") || relativeEndpoint.includes("\\")
    || relativeEndpoint.includes("?") || relativeEndpoint.includes("#")) {
    throw new Error("The Joko node returned a non-root-relative Extension credential endpoint.");
  }
  const base = new URL(normalizeNodeOrigin(origin));
  const endpoint = new URL(relativeEndpoint, base);
  if (endpoint.origin !== base.origin || endpoint.pathname !== relativeEndpoint
    || endpoint.username !== "" || endpoint.password !== "") {
    throw new Error("The Joko node returned a cross-origin Extension credential endpoint.");
  }
  return endpoint.toString();
}

function validExtensionSetupIdentity(value: string): boolean {
  return value.length > 0 && value.length <= 512 && value === value.trim()
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

function assertExtensionLibraryAuthority(extensionId: string, expectedRevision: bigint): void {
  if (!/^extension_[a-f0-9]{32}$/u.test(extensionId) || expectedRevision < 1n) {
    throw new Error("A current Extension Library is required.");
  }
}

function assertExtensionLibraryConfirmation(value: string): void {
  if (value.length === 0 || value.length > 256 || value !== value.trim()
    || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error("Enter the exact current Extension Library name.");
  }
}

function assertDownloadBlob(blob: BlobRef): void {
  if (!blob.blobId || !normalizeMediaType(blob.mediaType) || !/^[0-9a-f]{64}$/u.test(blob.sha256Hex)
    || blob.byteSize < 0n || blob.byteSize > BigInt(MOBILE_BLOB_PREVIEW_MAXIMUM_BYTES)) {
    throw new Error("The Blob is missing valid bounded download metadata.");
  }
}

function assertShareBlob(blob: BlobRef): void {
  const mediaType = normalizeMediaType(blob.mediaType);
  if (!blob.blobId || !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/u.test(mediaType)
    || !/^[0-9a-f]{64}$/u.test(blob.sha256Hex)
    || blob.byteSize < 0n || blob.byteSize > BigInt(MOBILE_FILE_SHARE_MAXIMUM_BYTES)
    || blob.byteSize > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("The Blob is missing valid bounded file-sharing metadata.");
  }
}

function assertBlobUploadSource(source: MobileBlobUploadSource): MobileBlobUploadSource & { readonly mediaType: string } {
  const mediaType = normalizeMediaType(source.mediaType);
  if (!source || typeof source !== "object" || typeof source.uri !== "string" || !source.uri
    || typeof source.fileName !== "string" || !source.fileName.trim() || source.fileName.length > 512
    || /[\u0000-\u001f\u007f]/u.test(source.fileName) || !mediaType
    || !Number.isSafeInteger(source.byteSize) || source.byteSize <= 0 || source.byteSize > MOBILE_FILE_SHARE_MAXIMUM_BYTES
    || !/^[0-9a-f]{64}$/u.test(source.sha256Hex)) {
    throw new Error("The staged attachment upload metadata is invalid.");
  }
  return { ...source, mediaType };
}

function validBlobTransferIdentity(value: string | undefined): value is string {
  return value !== undefined && value.length > 0 && value.length <= 512 && value.trim() === value
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

async function uploadNativeBlobFile(
  endpoint: string,
  source: MobileBlobUploadSource,
  headers: Readonly<Record<string, string>>,
  signal: AbortSignal | undefined,
  fetcher: typeof fetch
): Promise<{ readonly status: number; readonly body?: string }> {
  const { File, FileMode } = await import("expo-file-system");
  const { sha256 } = await import("@noble/hashes/sha2.js");
  signal?.throwIfAborted();
  const file = new File(source.uri);
  if (!file.exists || file.size !== source.byteSize) throw new Error("The staged attachment changed before upload.");
  const handle = file.open(FileMode.ReadOnly);
  const digest = sha256.create();
  const lifetime = new AbortController();
  const transferSignal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(10 * 60_000), ...(signal === undefined ? [] : [signal])]);
  let consumed = 0;
  let closed = false;
  let finished = false;
  let resolveConsumed!: () => void;
  let rejectConsumed!: (error: unknown) => void;
  const consumption = new Promise<void>((resolve, reject) => { resolveConsumed = resolve; rejectConsumed = reject; });
  void consumption.catch(() => undefined);
  const close = (): void => { if (!closed) { closed = true; handle.close(); } };
  let bodyController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const onAbort = (): void => {
    const error = transferSignal.reason ?? new Error("The attachment upload was cancelled.");
    rejectConsumed(error);
    try { close(); } catch (closeError) { rejectConsumed(closeError); }
    if (!finished) bodyController?.error(error);
  };
  const body = new ReadableStream<Uint8Array>({
    start(controller) { bodyController = controller; },
    pull(controller) {
      try {
        transferSignal.throwIfAborted();
        if (consumed === source.byteSize) {
          const hash = [...digest.digest()].map(byte => byte.toString(16).padStart(2, "0")).join("");
          if (!file.exists || file.size !== source.byteSize || hash !== source.sha256Hex) {
            throw new Error("The staged attachment changed while it was uploaded.");
          }
          finished = true; close(); controller.close(); resolveConsumed(); return;
        }
        const maximum = Math.min(64 * 1024, source.byteSize - consumed);
        const chunk = handle.readBytes(maximum);
        if (chunk.byteLength < 1 || chunk.byteLength > maximum) throw new Error("The staged attachment ended unexpectedly during upload.");
        consumed += chunk.byteLength;
        digest.update(chunk);
        controller.enqueue(chunk);
      } catch (error) {
        close(); rejectConsumed(error); controller.error(error);
      }
    },
    cancel(reason) { close(); if (!finished) rejectConsumed(reason ?? new Error("The attachment upload was cancelled.")); }
  }, { highWaterMark: 0 });
  transferSignal.addEventListener("abort", onAbort, { once: true });
  if (transferSignal.aborted) onAbort();
  try {
    const result = await fetcher(endpoint, {
      method: "PUT", headers: { ...headers }, body, signal: transferSignal,
      redirect: "error", cache: "no-store", duplex: "half"
    } as RequestInit);
    transferSignal.throwIfAborted();
    if (result.ok) await consumption;
    await result.body?.cancel();
    return { status: result.status };
  } finally {
    transferSignal.removeEventListener("abort", onAbort);
    lifetime.abort();
    close();
  }
}

async function collectStablePages<T, Page extends {
  readonly nextPageToken: string;
  readonly totalSize: bigint;
  readonly revision: string;
}>(
  readPage: (pageToken: string) => Promise<Page>,
  label: string,
  valuesOf: (page: Page) => readonly T[]
): Promise<{ readonly values: T[]; readonly revision: string }> {
  const values: T[] = [];
  const tokens = new Set<string>();
  let pageToken = "";
  let totalSize: bigint | undefined;
  let revision: string | undefined;
  while (true) {
    const page = await readPage(pageToken);
    const pageValues = valuesOf(page);
    if (page.totalSize < 0n || !page.revision) throw new Error(`The Joko node returned invalid ${label} metadata.`);
    if (totalSize === undefined) { totalSize = page.totalSize; revision = page.revision; }
    else if (totalSize !== page.totalSize || revision !== page.revision) throw new Error(`${label} changed while paging.`);
    values.push(...pageValues);
    if (!page.nextPageToken) break;
    if (page.nextPageToken === pageToken || tokens.has(page.nextPageToken)) {
      throw new Error(`The Joko node returned a cyclic ${label} page token.`);
    }
    tokens.add(page.nextPageToken);
    pageToken = page.nextPageToken;
    if (tokens.size > 10_000) throw new Error(`${label} exceeded the supported page count.`);
  }
  if (BigInt(values.length) !== totalSize) throw new Error(`The Joko node returned an incomplete ${label}.`);
  return { values, revision: revision! };
}

function safeResultCount(value: bigint, label: string): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`The Joko node returned an oversized ${label} count.`);
  return Number(value);
}

function responseRevision(revision: { readonly etag: string; readonly value: bigint } | undefined): string {
  const value = revision?.etag || revision?.value.toString(10) || "";
  if (!value) throw new Error("The Joko node returned an unfenced result.");
  return value;
}

function validCatalogIdentity(value: unknown, maximum = 4_096): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maximum && value === value.trim()
    && !/[\u0000-\u001f\u007f\u2028\u2029]/u.test(value);
}

function validCatalogLabel(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 4_096
    && !/[\u0000-\u001f\u007f\u2028\u2029]/u.test(value);
}

function artifactReferenceKind(value: ArtifactKind): boolean {
  return value === ArtifactKind.FILE || value === ArtifactKind.IMAGE || value === ArtifactKind.EXPORT
    || value === ArtifactKind.TOOL_RESULT || value === ArtifactKind.DIAGNOSTICS || value === ArtifactKind.DIFF;
}

function safeCatalogTimestamp(value: {
  readonly seconds: bigint;
  readonly nanos: number;
} | undefined): number | undefined {
  if (value === undefined || value.seconds < 0n || value.seconds > BigInt(Math.floor(Number.MAX_SAFE_INTEGER / 1_000))
    || !Number.isSafeInteger(value.nanos) || value.nanos < 0 || value.nanos > 999_999_999) return undefined;
  const milliseconds = Number(value.seconds) * 1_000 + Math.floor(value.nanos / 1_000_000);
  return Number.isSafeInteger(milliseconds) ? milliseconds : undefined;
}

export function normalizeNodeOrigin(value: string): string {
  const parsed = new URL(value.trim());
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("Use an HTTP(S) Joko node address.");
  if (parsed.username || parsed.password || parsed.search || parsed.hash || (parsed.pathname !== "/" && parsed.pathname !== "")) {
    throw new Error("Use only the Joko node origin, without credentials, path, query or fragment.");
  }
  if (parsed.protocol === "http:" && !isPrivateLanDiscoveryHost(parsed.hostname)) {
    throw new Error("Unencrypted HTTP is allowed only for a local/private-network Joko node. Use HTTPS elsewhere.");
  }
  return parsed.origin;
}

function boundedMobilePushIdentity(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length < 1 || value.length > 256 || value !== value.trim()
    || /[\u0000-\u001f\u007f\u2028\u2029]/u.test(value)) {
    throw new Error(`The Joko node returned an invalid ${label}.`);
  }
  return value;
}

function normalizedMobilePushTicket(ticket: MobilePushRevocationTicket): MobilePushRevocationTicket {
  const serverId = boundedMobilePushIdentity(ticket.serverId, "mobile push Server ID");
  const registrationId = boundedMobilePushIdentity(ticket.registrationId, "mobile push registration ID");
  const secret = ticket.secret.trim();
  if (!/^[A-Za-z0-9_-]{43}$/u.test(secret)) throw new Error("The mobile push revocation ticket is invalid.");
  return { serverId, registrationId, secret };
}

function wireMobilePushEnvironment(value: MobilePushEnvironment): WireMobilePushEnvironment {
  if (value === "android_direct") return WireMobilePushEnvironment.ANDROID_DIRECT;
  if (value === "fcm") return WireMobilePushEnvironment.FCM;
  return value === "sandbox" ? WireMobilePushEnvironment.APNS_SANDBOX : WireMobilePushEnvironment.APNS_PRODUCTION;
}

function wireMobilePushLocale(value: MobilePushLocale): WireMobilePushLocale {
  if (value === "en") return WireMobilePushLocale.EN;
  if (value === "zh-CN") return WireMobilePushLocale.ZH_CN;
  if (value === "zh-TW") return WireMobilePushLocale.ZH_TW;
  if (value === "ja") return WireMobilePushLocale.JA;
  return WireMobilePushLocale.KO;
}

function normalizedMobilePushToken(value: string): string {
  const token = value.trim();
  if (!token || token.length > 512 || /[\u0000-\u001f\u007f\u2028\u2029]/u.test(token)) {
    throw new Error("The native notification token is invalid.");
  }
  return token;
}

import { deviceAuthorizationOwner } from '@joko/connection-transport/device-authorization';
import { serverAccessClient } from '@joko/connection-transport/server-access';
import { ServerAccessService } from '@joko/contracts';
function credentialTransport(credential: PairedCredential, clients?: import('@joko/connection-transport').EndpointClientBindings): Transport {
  rememberEndpointTrust(credential);
  return transport(credential.origin, credential.authKey, credential.endpointPublicKey, credential.transportKind ?? 'https', clients);
}

function transport(origin: string, authKey?: string, endpointPublicKey?: string, transportKind?: EndpointTransportKind,
  clients?: import('@joko/connection-transport').EndpointClientBindings): Transport {
  const interceptors: Interceptor[] = authKey === undefined ? [] : [
    (next) => async (request) => {
      request.header.set("authorization", `Bearer ${authKey}`);
      request.header.set("x-joko-client-version", "0.1.0");
      return next(request);
    }
  ];
  return createConnectTransport({ baseUrl: origin, endpointPublicKey, transportKind, useBinaryFormat: true, interceptors,
    ...(clients && { clients }) });
}

export function parseNodeIdentity(server: {
  serverId: string;
  displayName: string;
  version: string;
  apiVersion: string;
  health: number;
  pairingEnabled: boolean;
} | undefined): NodeIdentity {
  if (!server?.serverId.trim() || !server.apiVersion.trim()) throw new Error("This address did not return a valid Joko node identity.");
  if (server.apiVersion !== JOKO_API_VERSION) {
    throw new Error(`This Joko app supports API ${JOKO_API_VERSION}, but the node reports ${server.apiVersion}.`);
  }
  return {
    serverId: server.serverId,
    displayName: server.displayName || "Joko node",
    version: server.version,
    apiVersion: server.apiVersion,
    health: server.health,
    pairingEnabled: server.pairingEnabled
  };
}

function options(signal?: AbortSignal): { signal: AbortSignal } | undefined { return signal === undefined ? undefined : { signal }; }

function assertRemoteDesktopPeer(expected: DevicePeerRouteIdentity, actual: DevicePeerRouteIdentity | undefined): void {
  const expectedKey = remoteDesktopPeerKey(expected);
  if (expectedKey === undefined || remoteDesktopPeerKey(actual) !== expectedKey) {
    throw new Error("The Joko node returned Remote Desktop data for another device route.");
  }
}

const REMOTE_DESKTOP_MODE_ID = /^[0-9]{1,10}$/u;
const REMOTE_DESKTOP_CURSOR_PNG_LIMIT = 49_152;

function validRemoteDesktopCursor(cursor: RemoteDesktopCursor): boolean {
  const png = cursor.png;
  return typeof cursor.visible === "boolean"
    && [cursor.x, cursor.y, cursor.width, cursor.height, cursor.hotX, cursor.hotY].every(Number.isFinite)
    && cursor.x >= 0 && cursor.x <= 1 && cursor.y >= 0 && cursor.y <= 1
    && cursor.width > 0 && cursor.width <= 256 && cursor.height > 0 && cursor.height <= 256
    && cursor.hotX >= 0 && cursor.hotX <= cursor.width && cursor.hotY >= 0 && cursor.hotY <= cursor.height
    && png instanceof Uint8Array && png.length >= 33 && png.length <= REMOTE_DESKTOP_CURSOR_PNG_LIMIT
    && png[0] === 0x89 && png[1] === 0x50 && png[2] === 0x4e && png[3] === 0x47
    && png[4] === 0x0d && png[5] === 0x0a && png[6] === 0x1a && png[7] === 0x0a
    && png[8] === 0 && png[9] === 0 && png[10] === 0 && png[11] === 13
    && png[12] === 0x49 && png[13] === 0x48 && png[14] === 0x44 && png[15] === 0x52
    && pngDimension(png, 16) >= 1 && pngDimension(png, 16) <= 512
    && pngDimension(png, 20) >= 1 && pngDimension(png, 20) <= 512;
}

function pngDimension(png: Uint8Array, offset: number): number {
  return png[offset]! * 0x1000000 + png[offset + 1]! * 0x10000 + png[offset + 2]! * 0x100 + png[offset + 3]!;
}

function validRemoteDesktopDisplayModes(modes: readonly RemoteDesktopDisplayMode[]): boolean {
  return modes.length >= 1 && modes.length <= 256
    && modes.filter((mode) => mode.current).length === 1
    && new Set(modes.map((mode) => mode.modeId)).size === modes.length
    && modes.every((mode) => REMOTE_DESKTOP_MODE_ID.test(mode.modeId)
      && Number.isInteger(mode.width) && mode.width >= 1 && mode.width <= 32_768
      && Number.isInteger(mode.height) && mode.height >= 1 && mode.height <= 32_768
      && typeof mode.current === "boolean" && typeof mode.native === "boolean");
}

async function listTaskModelGroups(credential: PairedCredential, signal?: AbortSignal, includeCapacity = false): Promise<MobileTaskModelGroupCatalog | undefined> {
  try {
    const catalog = await createClient(ProviderGroupService, credentialTransport(credential)).listTaskModelGroups({ includeCapacity }, options(signal));
    signal?.throwIfAborted();
    const config = selectableTaskModelGroupConfig(catalog);
    if (!config) return;
    const groups = config.groups.map(group => ({ id: group.groupId, name: group.name }));
    return { revision: config.revision.toString(), groups,
      ...(includeCapacity ? { quotas: catalog.quotas.filter(item => groups.some(group => group.id === item.groupId)) } : {}) };
  } catch (error) {
    if (error instanceof ConnectError && [Code.Unimplemented, Code.PermissionDenied].includes(error.code)) return undefined;
    throw error;
  }
}

export const mobileNetwork: MobileNetwork = {
  async *watchCarPlayTasks(credential, signal) {
    const rpc = createClient(MobilePartnerVoiceService, credentialTransport(credential));
    for await (const response of rpc.watchCarPlayTasks({}, { signal })) yield response.tasks;
  },
  async readCarPlayConclusion(credential, task, signal) {
    const { sessionId, sessionGeneration, revision } = task;
    const response = await createClient(MobilePartnerVoiceService, credentialTransport(credential))
      .readCarPlayConclusion({ sessionId, sessionGeneration, revision }, { signal });
    return response.text;
  },
  async controlPartnerVoice(credential, partnerId, control, signal, carPlay) {
    const reply = await createClient(MobilePartnerVoiceService, credentialTransport(credential)).controlMobilePartnerVoice(
      { partnerId, control, carPlay }, options(signal));
    if (!reply.state) throw new Error("The Partner voice response was empty.");
    return reply.state;
  },
  listTaskModelGroups,
  async previewTaskModelGroup(credential, choice, hasImages, signal) {
    const { selected, effortId } = await createClient(ProviderGroupService, credentialTransport(credential)).previewTaskModelGroup({
      selection: { groupId: choice.groupId, expectedRevision: BigInt(choice.revision), hasImages }
    }, options(signal));
    const source = selected?.source;
    return selected?.available && source ? { backendId: source.backendId, providerId: source.providerId,
      modelId: source.modelId, ...(effortId ? { effortId } : {}), supportsImages: selected.supportsImages } : undefined;
  },
  deviceAuthorizationTransport: invitation => transport(invitation.origin, undefined, invitation.endpointPublicKey, invitation.endpointTransport?.kind ?? 'https'),
  deviceAuthorizationOwner: (credential, assertCurrent) => deviceAuthorizationOwner(createClient(ConnectionService, credentialTransport(credential)), assertCurrent),
  serverAccess: (credential, assertCurrent) => serverAccessClient(createClient(ServerAccessService, credentialTransport(credential)), assertCurrent, `${credential.serverId}:${credential.connectionId}`),
  inputHandoffApi: (credential, scope) => createMobileInputHandoffApi({ credential, scope, transport: credentialTransport(credential) }),
  listInputHandoffTasks: (credential, signal) => readMobileInputHandoffTasks(credentialTransport(credential), signal),
  async inspect(origin, signal) {
    const response = await createClient(ConnectionService, transport(normalizeNodeOrigin(origin))).getServerInfo({}, options(signal));
    const identity = parseNodeIdentity(response.server);
    assertTrustedEndpointServerId(normalizeNodeOrigin(origin), identity.serverId);
    return identity;
  },
  async discover(rawOrigin, signal) {
    const origin = normalizeNodeOrigin(rawOrigin);
    const response = await createClient(ConnectionService, transport(origin)).listDiscoveredNodes({}, options(signal));
    const receivedAt = Date.now();
    return response.nodes.map((node) => {
      const value: DiscoveredNodeRecord = {
        serverId: node.serverId,
        displayName: node.displayName,
        origin: node.origin,
        version: node.version,
        apiVersion: node.apiVersion,
        pairingEnabled: node.pairingEnabled,
        lastSeen: receivedAt
      };
      validateDiscoveredNode(value);
      return value;
    });
  },
  async requestPairing(rawOrigin, deviceName, platform, deviceNameSource, signal) {
    const origin = normalizeNodeOrigin(rawOrigin);
    const client = createClient(ConnectionService, transport(origin));
    const node = parseNodeIdentity((await client.getServerInfo({}, options(signal))).server);
    assertTrustedEndpointServerId(origin, node.serverId);
    if (!node.pairingEnabled) throw new Error("Pairing is closed on this Joko node. Ask the node owner to open pairing.");
    const args = { deviceDisplayName: deviceName.trim(), deviceKind: DeviceKind.MOBILE, platform, appVersion: "0.1.0", deviceNameSource };
    const challenge = (await client.beginPairing(args, options(signal))).challenge;
    if (!challenge?.challengeId) throw new Error("The Joko node did not return a pairing challenge.");
    return { identity: node, challengeId: challenge.challengeId };
  },
  async cancelPairing(origin, challengeId, signal, endpointPublicKey, transportKind) {
    await createClient(ConnectionService, transport(normalizeNodeOrigin(origin), undefined, endpointPublicKey, transportKind)).cancelPairing({ challengeId }, options(signal));
  },
  async authorizeNewDevice(credential, signal, authorization) {
    rememberEndpointTrust(credential);
    const selectedTransport = credential.endpointPublicKey === undefined ? undefined : trustedEndpointTransport(credential.origin, credential.endpointPublicKey, credential.transportKind ?? 'https');
    const relayRequest = requireIrohRelayInvitationRequest(selectedTransport, authorization);
    const request = relayRequest === undefined ? undefined : { ...relayRequest }, confirmLease = authorization?.onIrohRelayLease;
    const client = createClient(ConnectionService, credentialTransport(credential));
    const info = (await client.getServerInfo({}, options(signal))).server;
    signal?.throwIfAborted();
    if (info?.serverId !== credential.serverId) throw new Error("The Joko node identity changed.");
    const endpointPublicKey = normalizeEndpointPublicKey(credential.endpointPublicKey ?? (isLoopbackEndpoint(credential.origin) ? info.endpointPublicKey : ""));
    let endpointTransport = endpointTransportForNewDevice(selectedTransport);
    if (request !== undefined && selectedTransport?.kind === 'iroh') {
      const reply = await client.issueIrohRelayInvitation({ ...request, nodeEndpointId: selectedTransport.endpointId }, options(signal));
      signal?.throwIfAborted();
      endpointTransport = irohTransportForRecipient({ transport: selectedTransport, origin: credential.origin, serverId: credential.serverId, endpointPublicKey, request, invitation: reply.invitation, allowExpiredReceipt: true });
      await confirmLease?.(endpointTransport.relayTokenExpiresAt!); signal?.throwIfAborted();
      if (endpointTransport.relayTokenExpiresAt! <= Date.now()) throw new Error('The original relay lease expired. Authorize the new device again to explicitly renew that confirmed request.');
    }
    const challenge = (await client.beginPairing({ deviceDisplayName: "New device", deviceKind: DeviceKind.UNSPECIFIED, appVersion: "0.1.0" }, options(signal))).challenge;
    signal?.throwIfAborted();
    if (!challenge?.challengeId || !challenge.humanCode || !challenge.expiresAt) throw new Error("The new-device invitation could not be confirmed. Check node connections before retrying.");
    const challengeExpiresAt = Number(challenge.expiresAt.seconds) * 1000 + Math.floor(challenge.expiresAt.nanos / 1_000_000);
    const expiresAt = endpointTransport?.kind === 'iroh' && endpointTransport.relayTokenExpiresAt !== undefined ? Math.min(challengeExpiresAt, endpointTransport.relayTokenExpiresAt) : challengeExpiresAt;
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) throw new Error("The new-device invitation expired.");
    const origin = endpointTransport === undefined ? pairingVerificationOrigin(challenge.verificationUri) : credential.origin;
    return { challengeId: challenge.challengeId, humanCode: challenge.humanCode, expiresAt, origin, serverId: credential.serverId, endpointPublicKey,
      ...(endpointTransport === undefined ? {} : { endpointTransport }),
      trustedInvitation: formatTrustedNodeInvitation({ origin, serverId: credential.serverId, endpointPublicKey, endpointTransport }) };
  },
  async completePairing(rawOrigin, challengeId, code, deviceName, platform, deviceNameSource, signal) {
    const origin = normalizeNodeOrigin(rawOrigin);
    const endpointPublicKey = trustedEndpointPublicKey(origin);
    const transportKind = endpointPublicKey === undefined ? undefined : trustedEndpointTransportKind(origin, endpointPublicKey);
    const client = createClient(ConnectionService, transport(origin, undefined, endpointPublicKey, transportKind));
    const node = parseNodeIdentity((await client.getServerInfo({}, options(signal))).server);
    assertTrustedEndpointServerId(origin, node.serverId);
    const args = { deviceDisplayName: deviceName.trim(), deviceKind: DeviceKind.MOBILE, platform, appVersion: "0.1.0", deviceNameSource };
    const result = (await client.completePairing({ ...args, challengeId, humanCode: code.trim() }, options(signal))).result;
    if (!result?.connection?.connectionId || !result.connection.connectionProfileId || !result.device?.deviceId
      || result.connection.deviceId !== result.device.deviceId || !result.authKey) {
      throw new Error("Pairing completed without a matching device and connection credential.");
    }
    return {
      identity: node,
      credential: {
        profileId: result.connection.connectionProfileId,
        origin, serverId: node.serverId, connectionId: result.connection.connectionId, endpointPublicKey,
        ...(transportKind === undefined || transportKind === 'https' ? {} : { transportKind }),
        deviceId: result.device.deviceId, displayName: result.connection.displayName || deviceName.trim(), authKey: result.authKey
      }
    };
  },
  async readOwner(credential, currentDeviceNameSource, signal) {
    const response = await createClient(EventService, credentialTransport(credential)).getSnapshot({
      scope: { kind: { case: "owner", value: {} } }, currentDeviceNameSource
    }, options(signal));
    const snapshot = response.snapshot;
    const connections = snapshot?.connections.filter((item) => item.connectionId === credential.connectionId) ?? [];
    const devices = snapshot?.devices.filter((item) => item.deviceId === credential.deviceId) ?? [];
    if (!snapshot || connections.length !== 1 || devices.length !== 1) {
      throw new Error("The Joko node returned an incomplete or ambiguous owner snapshot.");
    }
    return { connection: connections[0]!, device: devices[0]!, snapshot };
  },
  async listModelSourceRemoteHosts(credential, targetId, signal) {
    const client = createClient(RemoteHostService, credentialTransport(credential));
    const rows: RemoteHost[] = [], tokens = new Set<string>();
    let pageToken = "";
    for (let pageIndex = 0; pageIndex < 100; pageIndex += 1) {
      const response = await client.listRemoteHosts({ targetId, page: { pageSize: 500, pageToken } }, options(signal));
      signal?.throwIfAborted();
      for (const host of response.hosts) {
        if (host.targetId !== targetId || !host.hostId || !host.revision?.value || rows.some(row => row.hostId === host.hostId)) {
          throw new Error("The model source SSH Host catalog returned an invalid or duplicate identity.");
        }
        rows.push(host);
      }
      const next = response.page?.nextPageToken ?? "";
      if (!next) return rows;
      if (next.length > 2_048 || tokens.has(next) || next === pageToken) throw new Error("The model source SSH Host catalog cursor is invalid.");
      tokens.add(next); pageToken = next;
    }
    throw new Error("The model source SSH Host catalog exceeded its page limit.");
  },
  async listModelSourceDevicePeers(credential, signal) {
    const client = createClient(DevicePeerService, credentialTransport(credential));
    const rows: DevicePeerDescriptor[] = [], tokens = new Set<string>();
    let pageToken = "";
    for (let pageIndex = 0; pageIndex < 100; pageIndex += 1) {
      const response = await client.listDevicePeers({ page: { pageSize: 500, pageToken } }, options(signal));
      signal?.throwIfAborted();
      for (const peer of response.peers) {
        if (!remoteDesktopPeerKey(peer.route) || rows.some(row => row.route?.targetDeviceId === peer.route?.targetDeviceId)) {
          throw new Error("The model source task computer catalog returned an invalid or duplicate identity.");
        }
        rows.push(peer);
      }
      const next = response.page?.nextPageToken ?? "";
      if (!next) return rows;
      if (next.length > 2_048 || tokens.has(next) || next === pageToken) throw new Error("The model source task computer catalog cursor is invalid.");
      tokens.add(next); pageToken = next;
    }
    throw new Error("The model source task computer catalog exceeded its page limit.");
  },
  async listDevicePeerWakeTargets(credential, signal) {
    const client = createClient(DevicePeerService, credentialTransport(credential));
    const targets = new Map<string, DevicePeerWakeTarget>();
    const tokens = new Set<string>();
    let pageToken = "";
    try {
      for (let index = 0; index < 20; index++) {
        const page = await client.listDevicePeerWakeTargets({ page: { pageSize: 100, pageToken } }, options(signal));
        signal.throwIfAborted();
        for (const target of page.targets) {
          if (!target.deviceId || targets.has(target.deviceId)) throw new Error("The wake target directory returned an invalid device identity.");
          targets.set(target.deviceId, target);
        }
        const next = page.page?.nextPageToken ?? "";
        if (!next) return [...targets.values()];
        if (next.length > 2_048 || tokens.has(next)) throw new Error("The wake target directory cursor is invalid.");
        tokens.add(next);
        pageToken = next;
      }
      throw new Error("The wake target directory exceeded its page limit.");
    } catch (error) {
      if (error instanceof ConnectError && error.code === Code.Unimplemented) return undefined;
      throw error;
    }
  },
  async wakeDevicePeer(credential, targetDeviceId, requestId, signal) {
    const result = await createClient(DevicePeerService, credentialTransport(credential))
      .wakeDevicePeer({ targetDeviceId, requestId }, options(signal));
    signal.throwIfAborted();
    return checkedWakeReceipt(targetDeviceId, result);
  },
  async readDevicePeerWake(credential, targetDeviceId, requestId, signal) {
    const { receipt } = await createClient(DevicePeerService, credentialTransport(credential))
      .readDevicePeerWake({ targetDeviceId, requestId }, options(signal));
    signal.throwIfAborted();
    return receipt && checkedWakeReceipt(targetDeviceId, receipt);
  },
  piReleases(credential, targetDeviceId) {
    const client = createClient(PiReleaseService, credentialTransport(credential));
    return {
      state: async signal => create(PiReleaseStateSchema, { ...await client.getPiReleaseState({ targetDeviceId }, { signal }), $typeName: undefined }),
      check: signal => client.checkPiReleases({ targetDeviceId }, { signal }),
      select: async (version, expectedSelectionRevision, signal) => create(PiReleaseStateSchema, {
        ...await client.selectPiRelease({ version, expectedSelectionRevision, targetDeviceId }, { signal, timeoutMs: 155_000 }), $typeName: undefined
      })
    };
  },
  deviceTerminal(credential) {
    return createClient(DeviceTerminalService, credentialTransport(credential));
  },
  async getTaskProviderGroupRebalance(credential, sessionId, generation, signal) {
    const result = await createClient(ProviderGroupService, credentialTransport(credential)).getTaskProviderGroupRebalance({ sessionId, generation }, options(signal));
    signal.throwIfAborted(); return result.suggestion;
  },
  async getTaskPluginContinuation(credential, sessionId, sessionGeneration, failedRunId, signal) {
    signal.throwIfAborted();
    const result = await createClient(ProviderGroupService, credentialTransport(credential)).getTaskModelGroupSwitch({
      sessionId, sessionGeneration, failedRunId, supportsPluginContinuation: true
    }, options(signal));
    signal.throwIfAborted(); return result.offer;
  },
  async getProviderUsage(credential, backendId, providerId, signal) {
    signal?.throwIfAborted();
    if (!backendId || !providerId || backendId.length > 256 || providerId.length > 256
      || /[\x00-\x1f\x7f]/u.test(backendId + providerId)) throw new Error("The account usage route is invalid.");
    const result = await createClient(BackendService, credentialTransport(credential))
      .getProviderUsage({ backendId, providerId }, options(signal));
    signal?.throwIfAborted();
    if (result.accountUsage && result.accountUsage.providerId !== providerId) throw new Error("The account usage Provider changed.");
    return result.accountUsage;
  },
  async getHomeUsage(credential, signal, days = 1) {
    const result = await createClient(BackendService, credentialTransport(credential)).getUsageHistory({ days }, options(signal));
    signal.throwIfAborted();
    return result.history;
  },
  providerSharingOwner(credential, check, lifetime) {
    check();
    const transport = credentialTransport(credential);
    const api = createProviderSharingApi(createClient(ProviderSharingService, transport), check, lifetime);
    return { list: api.list, createLink: api.createLink, revokeLink: api.revokeLink, member: api.member, decide: api.decide, reshare: api.reshare,
      async catalog(signal) {
        const request = AbortSignal.any([lifetime, signal]);
        request.throwIfAborted(); check();
        const catalog = await createClient(HostedAgentService, transport).getHostedAgentCatalog({ format: 1 }, options(request));
        request.throwIfAborted(); check();
        return catalog;
      } };
  },
  async listReceivedProviderShares(credential, signal) {
    signal.throwIfAborted();
    const result = await createClient(ProviderSharingService, credentialTransport(credential)).listProviderShares({}, options(signal));
    signal.throwIfAborted();
    return result.received;
  },
  async getReceivedProviderShareQuota(credential, joinId, signal) {
    signal.throwIfAborted();
    const result = await createClient(ProviderSharingService, credentialTransport(credential))
      .getReceivedProviderShareInsights({ joinId, includeUsage: false }, options(signal));
    signal.throwIfAborted();
    return result.insights;
  },
  providerAccountResets(credential, ownerKey, newId, assertCurrent) {
    return createProviderAccountResetApi({ ownerKey, connectionId: credential.connectionId, transport: credentialTransport(credential),
      newId, assertCurrent });
  },
  async listRemoteDesktopHosts(credential, signal) {
    const client = createClient(RemoteDesktopService, credentialTransport(credential));
    const hosts: DevicePeerDescriptor[] = [];
    const seen = new Set<string>();
    let pageToken = "";
    for (let pageIndex = 0; pageIndex < 100; pageIndex += 1) {
      const response = await client.listRemoteDesktopHosts({ page: { pageSize: 100, pageToken } }, options(signal));
      if (!response.page) throw new Error("The Joko node did not return Remote Desktop host page metadata.");
      for (const host of response.hosts) {
        const key = remoteDesktopPeerKey(host.route);
        if (key === undefined || seen.has(key) || !host.displayName.trim()) {
          throw new Error("The Joko node returned an invalid or duplicate Remote Desktop host.");
        }
        seen.add(key);
        hosts.push(host);
      }
      const next = response.page.nextPageToken;
      if (!next) return Object.freeze(hosts);
      if (next === pageToken || next.length > 2_048) throw new Error("The Remote Desktop host cursor is invalid.");
      pageToken = next;
    }
    throw new Error("The Remote Desktop host catalog exceeded its bounded page count.");
  },
  async getRemoteDesktopCapabilities(credential, peer, signal) {
    const response = await createClient(RemoteDesktopService, credentialTransport(credential))
      .getRemoteDesktopCapabilities({ peer }, options(signal));
    assertRemoteDesktopPeer(peer, response.peer);
    if (!response.capabilities) throw new Error("The Joko node returned no Remote Desktop capabilities.");
    return response.capabilities;
  },
  async getRemoteDesktopPermissions(credential, peer, signal) {
    const response = await createClient(RemoteDesktopService, credentialTransport(credential))
      .getRemoteDesktopPermissions({ peer }, options(signal));
    assertRemoteDesktopPeer(peer, response.peer);
    if (!response.permissions) throw new Error("The Joko node returned no Remote Desktop permissions.");
    return response.permissions;
  },
  async showRemoteDesktopPermissionGuide(credential, peer, signal) {
    const response = await createClient(RemoteDesktopService, credentialTransport(credential))
      .showRemoteDesktopPermissionGuide({ peer }, options(signal));
    assertRemoteDesktopPeer(peer, response.peer);
    if (!response.permissions) throw new Error("The Joko node returned no Remote Desktop permissions.");
    return response.permissions;
  },
  async startRemoteDesktop(credential, peer, displayId, mode, signal, control, inputHandoffRequestId) {
    const response = await createClient(RemoteDesktopService, credentialTransport(credential))
      .startRemoteDesktop({ peer, displayId, mode, control: control === true, inputHandoffRequestId }, options(signal));
    assertRemoteDesktopPeer(peer, response.peer);
    const lease = response.lease;
    if (!lease?.leaseId || !lease.display?.displayId || lease.inputHandoffRequestId !== inputHandoffRequestId
      || (inputHandoffRequestId === undefined ? lease.window !== undefined || lease.display.displayId !== displayId
        : !inputHandoffRequestId || !lease.window?.app || ![lease.display.width, lease.display.height].every(size => size > 0 && size <= 32_768))) {
      throw new Error("The Joko node returned an invalid Remote Desktop lease.");
    }
    return lease;
  },
  async heartbeatRemoteDesktop(credential, peer, leaseId, signal) {
    const response = await createClient(RemoteDesktopService, credentialTransport(credential))
      .heartbeatRemoteDesktop({ peer, leaseId }, options(signal));
    assertRemoteDesktopPeer(peer, response.peer);
    if (!response.state) throw new Error("The Joko node returned no Remote Desktop control state.");
    return response.state;
  },
  async stopRemoteDesktop(credential, peer, leaseId, exit, signal) {
    if (typeof exit.lockScreen !== "boolean" || typeof exit.controlGeneration !== "bigint" || exit.controlGeneration < 0n
      || (exit.allowPrivacyScreen !== undefined && (typeof exit.allowPrivacyScreen !== "boolean" || (exit.allowPrivacyScreen && !exit.lockScreen)))
      || exit.controlGeneration > 0xffffffffffffffffn
      || (exit.lockScreen ? exit.controlGeneration < 1n : exit.controlGeneration !== 0n)) {
      throw new Error("Invalid Remote Desktop exit authority.");
    }
    const response = await createClient(RemoteDesktopService, credentialTransport(credential))
      .stopRemoteDesktop({ peer, leaseId, ...exit }, options(signal));
    assertRemoteDesktopPeer(peer, response.peer);
  },
  async setRemoteDesktopControl(credential, peer, leaseId, enabled, signal) {
    const response = await createClient(RemoteDesktopService, credentialTransport(credential))
      .setRemoteDesktopControl({ peer, leaseId, enabled }, options(signal));
    assertRemoteDesktopPeer(peer, response.peer);
    if (!response.state) throw new Error("The Joko node returned no Remote Desktop control state.");
    return response.state;
  },
  async setRemoteDesktopPresentation(credential, peer, leaseId, enabled, signal) {
    const response = await createClient(RemoteDesktopService, credentialTransport(credential))
      .setRemoteDesktopPresentation({ peer, leaseId, enabled }, options(signal));
    assertRemoteDesktopPeer(peer, response.peer);
    if (!response.state) throw new Error("The Joko node returned no Remote Desktop presentation state.");
    return response.state;
  },
  async setRemoteDesktopHostMute(credential, peer, request, signal) {
    if (!request.leaseId || request.leaseId.length > 256 || request.controlGeneration < 1n
      || typeof request.enabled !== "boolean") throw new Error("Invalid Remote Desktop host mute request.");
    const response = await createClient(RemoteDesktopService, credentialTransport(credential))
      .setRemoteDesktopHostMute({ peer, request }, options(signal));
    assertRemoteDesktopPeer(peer, response.peer);
    if (!response.result) throw new Error("The Joko node returned no Remote Desktop host mute result.");
    return response.result;
  },
  async setRemoteDesktopPrivacyScreen(credential, peer, request, signal) {
    if (!request.leaseId || request.leaseId.length > 256 || request.controlGeneration < 1n
      || typeof request.enabled !== "boolean" || typeof request.lockOnExit !== "boolean") throw new Error("Invalid Remote Desktop privacy request.");
    const response = await createClient(RemoteDesktopService, credentialTransport(credential))
      .setRemoteDesktopPrivacyScreen({ peer, request }, options(signal));
    assertRemoteDesktopPeer(peer, response.peer);
    if (!response.result) throw new Error("The Joko node returned no Remote Desktop privacy result.");
    return response.result;
  },
  async getRemoteDesktopLockState(credential, peer, signal) {
    const response = await createClient(RemoteDesktopService, credentialTransport(credential))
      .getRemoteDesktopLockState({ peer }, options(signal));
    assertRemoteDesktopPeer(peer, response.peer);
    if (!response.result) throw new Error("CREDENTIAL_INVALID_MESSAGE");
    return response.result.state;
  },
  async requestRemoteDesktopCredentials(credential, peer, request, signal) {
    const action = request.request;
    const publicText = (value: unknown) => typeof value === "string" && value.length > 0 && new TextEncoder().encode(value).byteLength <= 4096;
    if (action.case === undefined || (action.case === "open" && (!publicText(action.value.offer) ||
      !publicText(action.value.descriptor))) || (action.case === "exchange" &&
      (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(action.value.handle) ||
        !action.value.ciphertext || action.value.ciphertext.length > 2 * 1024 * 1024 || !/^[\x20-\x7e]+$/u.test(action.value.ciphertext)))) {
      throw new Error("CREDENTIAL_INVALID_MESSAGE");
    }
    const response = await createClient(RemoteDesktopService, credentialTransport(credential))
      .requestRemoteDesktopCredentials({ peer, request }, options(signal));
    assertRemoteDesktopPeer(peer, response.peer);
    if (!response.result) throw new Error("CREDENTIAL_INVALID_MESSAGE");
    return response.result;
  },
  async setRemoteDesktopClipboardSync(credential, peer, request, signal) {
    if (!request.leaseId || request.leaseId.length > 256 || typeof request.controlGeneration !== "bigint"
      || request.controlGeneration < 1n || request.controlGeneration > 0xffffffffffffffffn
      || typeof request.enabled !== "boolean") throw new Error("Invalid Remote Desktop clipboard sync request.");
    const response = await createClient(RemoteDesktopService, credentialTransport(credential))
      .setRemoteDesktopClipboardSync({ peer, request }, options(signal));
    assertRemoteDesktopPeer(peer, response.peer);
    if (!response.result || response.result.syncGeneration < 1n || response.result.enabled !== request.enabled) {
      throw new Error("The Joko node returned an invalid Remote Desktop clipboard sync result.");
    }
    return response.result;
  },
  async getRemoteDesktopClipboardVersion(credential, peer, request, signal) {
    if (!request.leaseId || request.leaseId.length > 256 || typeof request.controlGeneration !== "bigint"
      || request.controlGeneration < 1n || request.controlGeneration > 0xffffffffffffffffn
      || typeof request.syncGeneration !== "bigint" || request.syncGeneration < 1n
      || request.syncGeneration > 0xffffffffffffffffn) throw new Error("Invalid Remote Desktop clipboard version request.");
    const response = await createClient(RemoteDesktopService, credentialTransport(credential))
      .getRemoteDesktopClipboardVersion({ peer, request }, options(signal));
    assertRemoteDesktopPeer(peer, response.peer);
    if (!response.result || !isRemoteDesktopClipboardVersion(response.result.version)) {
      throw new Error("The Joko node returned an invalid Remote Desktop clipboard version.");
    }
    return response.result;
  },
  async sendRemoteDesktopInput(credential, peer, leaseId, controlGeneration, sequence, events, signal) {
    const response = await createClient(RemoteDesktopService, credentialTransport(credential))
      .sendRemoteDesktopInput({ peer, leaseId, controlGeneration, sequence, events: [...events] }, options(signal));
    assertRemoteDesktopPeer(peer, response.peer);
  },
  async getRemoteDesktopIceConfiguration(credential, peer, leaseId, signal) {
    const response = await createClient(RemoteDesktopService, credentialTransport(credential))
      .getRemoteDesktopIceConfiguration({ peer, leaseId }, options(signal));
    assertRemoteDesktopPeer(peer, response.peer);
    return Object.freeze([...response.iceServers]);
  },
  async createRemoteDesktopOffer(credential, peer, leaseId, attemptId, offerSdp, settings, cursorOverlay, signal) {
    const response = await createClient(RemoteDesktopService, credentialTransport(credential))
      .createRemoteDesktopOffer({ peer, leaseId, attemptId, offerSdp, settings, cursorOverlay }, options(signal));
    assertRemoteDesktopPeer(peer, response.peer);
    if (!response.offer || response.offer.attemptId !== attemptId || !response.offer.answerSdp) {
      throw new Error("The Joko node returned an invalid Remote Desktop answer.");
    }
    return response.offer;
  },
  async exchangeRemoteDesktopIce(credential, peer, leaseId, attemptId, candidates, after, signal) {
    const response = await createClient(RemoteDesktopService, credentialTransport(credential))
      .exchangeRemoteDesktopIce({ peer, leaseId, attemptId, candidates: [...candidates], after }, options(signal));
    assertRemoteDesktopPeer(peer, response.peer);
    if (!response.exchange || response.exchange.attemptId !== attemptId) {
      throw new Error("The Joko node returned an invalid Remote Desktop ICE exchange.");
    }
    return response.exchange;
  },
  async getRemoteDesktopFrame(credential, peer, leaseId, cursorOverlay, signal) {
    const response = await createClient(RemoteDesktopService, credentialTransport(credential))
      .getRemoteDesktopFrame({ peer, leaseId, cursorOverlay }, options(signal));
    assertRemoteDesktopPeer(peer, response.peer);
    if (!response.result) throw new Error("The Joko node returned no Remote Desktop frame result.");
    const jpeg = response.result.frame?.jpeg;
    if (jpeg && (jpeg.length > 180_000 || jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8
      || jpeg[jpeg.length - 2] !== 0xff || jpeg[jpeg.length - 1] !== 0xd9)) {
      throw new Error("The Remote Desktop frame exceeds its portable JPEG bounds.");
    }
    const cursor = response.result.frame?.cursor;
    if (cursor !== undefined && !validRemoteDesktopCursor(cursor)) {
      throw new Error("The Remote Desktop cursor exceeds its portable bounds.");
    }
    return response.result;
  },
  async listRemoteDesktopDisplayModes(credential, peer, leaseId, signal) {
    const response = await createClient(RemoteDesktopService, credentialTransport(credential))
      .listRemoteDesktopDisplayModes({ peer, leaseId }, options(signal));
    assertRemoteDesktopPeer(peer, response.peer);
    if (!validRemoteDesktopDisplayModes(response.modes)) {
      throw new Error("The Joko node returned invalid Remote Desktop display modes.");
    }
    return Object.freeze([...response.modes]);
  },
  async setRemoteDesktopDisplayMode(credential, peer, leaseId, controlGeneration, modeId, temporary, signal, control) {
    if (!REMOTE_DESKTOP_MODE_ID.test(modeId) || controlGeneration < 1n) {
      throw new Error("A current Remote Desktop display mode authority is required.");
    }
    const response = await createClient(RemoteDesktopService, credentialTransport(credential))
      .setRemoteDesktopDisplayMode({ peer, leaseId, controlGeneration, modeId, temporary, control: control === true }, options(signal));
    assertRemoteDesktopPeer(peer, response.peer);
    if (!response.result) throw new Error("The Joko node returned no Remote Desktop mode result.");
    return response.result;
  },
  async setRemoteDesktopViewerDisplay(credential, peer, leaseId, controlGeneration, width, height, signal, control) {
    if (controlGeneration < 1n || !Number.isSafeInteger(width) || width < 320 || width > 2_560
      || !Number.isSafeInteger(height) || height < 320 || height > 2_560) {
      throw new Error("A current Remote Desktop viewer display authority and valid dimensions are required.");
    }
    const response = await createClient(RemoteDesktopService, credentialTransport(credential))
      .setRemoteDesktopViewerDisplay({ peer, leaseId, controlGeneration, width, height, control: control === true }, options(signal));
    assertRemoteDesktopPeer(peer, response.peer);
    if (!response.result?.lease) throw new Error("The Joko node returned no Remote Desktop viewer display result.");
    return response.result;
  },
  async restoreRemoteDesktopViewerDisplay(credential, peer, leaseId, controlGeneration, signal, control) {
    if (controlGeneration < 1n) throw new Error("A current Remote Desktop viewer display authority is required.");
    const response = await createClient(RemoteDesktopService, credentialTransport(credential))
      .restoreRemoteDesktopViewerDisplay({ peer, leaseId, controlGeneration, control: control === true }, options(signal));
    assertRemoteDesktopPeer(peer, response.peer);
    if (!response.result?.lease) throw new Error("The Joko node returned no Remote Desktop viewer display restore result.");
    return response.result;
  },
  async performRemoteDesktopSystemAction(credential, peer, leaseId, controlGeneration, action, signal) {
    if (controlGeneration < 1n) throw new Error("A current Remote Desktop system action authority is required.");
    const kind = action === "workspaceLeft" ? RemoteDesktopSystemActionKind.WORKSPACE_LEFT
      : action === "workspaceRight" ? RemoteDesktopSystemActionKind.WORKSPACE_RIGHT
        : action === "systemMenu" ? RemoteDesktopSystemActionKind.SYSTEM_MENU : undefined;
    if (kind === undefined) throw new Error("The Remote Desktop system action is invalid.");
    const response = await createClient(RemoteDesktopService, credentialTransport(credential))
      .performRemoteDesktopSystemAction({ peer, request: { leaseId, controlGeneration, action: kind } }, options(signal));
    assertRemoteDesktopPeer(peer, response.peer);
    if (!response.result || response.result.action !== kind || response.result.settingsLink !== undefined) {
      throw new Error("The Joko node returned an invalid Remote Desktop system action result.");
    }
    return action;
  },
  async openRemoteDesktopSettings(credential, peer, leaseId, controlGeneration, settingsLink, signal) {
    if (!leaseId || controlGeneration < 1n || !parseTaskSettingsLink(settingsLink)) {
      throw new Error("A current Remote Desktop control and a valid settings link are required.");
    }
    const action = RemoteDesktopSystemActionKind.OPEN_SETTINGS;
    const response = await createClient(RemoteDesktopService, credentialTransport(credential))
      .performRemoteDesktopSystemAction({ peer, request: { leaseId, controlGeneration, action, settingsLink } }, options(signal));
    assertRemoteDesktopPeer(peer, response.peer);
    if (response.result?.action !== action || response.result.settingsLink !== settingsLink) {
      throw new Error("The requested settings page was not confirmed.");
    }
    return settingsLink;
  },
  async transferRemoteDesktopClipboardText(credential, peer, transferValue, signal) {
    const response = await createClient(RemoteDesktopService, credentialTransport(credential))
      .transferRemoteDesktopClipboardText({ peer, transfer: transferValue }, options(signal));
    assertRemoteDesktopPeer(peer, response.peer);
    if (!response.result) throw new Error("The Joko node returned no Remote Desktop clipboard text result.");
    return response.result;
  },
  async transferRemoteDesktopClipboardContent(credential, peer, transferValue, signal) {
    const response = await createClient(RemoteDesktopService, credentialTransport(credential))
      .transferRemoteDesktopClipboardContent({ peer, transfer: transferValue }, options(signal));
    assertRemoteDesktopPeer(peer, response.peer);
    if (!response.result) throw new Error("The Joko node returned no Remote Desktop clipboard content result.");
    return response.result;
  },
  partnerAutonomyApi(credential, ownerKey, newOperationId, assertCurrent) {
    const transport = credentialTransport(credential);
    const routineRpc = createClient(PartnerRoutineService, transport);
    return createPartnerAutonomyApi({ rpc: createClient(PartnerService, transport), ownerKey, assertCurrent, newOperationId,
      nightlyLearning: partnerId => createPartnerNightlyLearningApi({
        rpc: routineRpc, partnerId, ownerKey, newRequestId: newOperationId, assertCurrent
      }),
      routines: partnerId => createPartnerRoutineApi({
        rpc: routineRpc, partnerId, ownerKey, newRequestId: newOperationId, assertCurrent
      }) });
  },
  mcpAppApi(credential, ownerKey) {
    const current = credentialTransport(credential);
    const metadata = createClient(McpAppService, current), native = createClient(McpAppNativeService, current);
    return { ownerKey, metadata: (request, signal) => metadata.operate(request, { ...options(signal), timeoutMs: 120_000 }),
      native: (request, signal) => native.operate(request, { ...options(signal), timeoutMs: 120_000 }) };
  },
  extensionCardApi(credential) {
    const connection = credentialTransport(credential), client = createClient(ExtensionCardService, connection), artifacts = createClient(ArtifactService, connection);
    return { ...client, formScope: sessionId => extensionCardFormDeliveryScope(credential, sessionId),
      uploadAttachment: async (sessionId, cardId, source, inline, signal) => {
        const exact = assertBlobUploadSource(source); signal.throwIfAborted();
        if (exact.byteSize > 16 * 1024 * 1024) throw new Error("Mail attachment exceeds 16 MB.");
        const response = await client.beginAttachment({ sessionId, cardId, inline, fileName: exact.fileName, mediaType: exact.mediaType, byteSize: BigInt(exact.byteSize), sha256Hex: exact.sha256Hex }, options(signal));
        await uploadVerifiedBlob(credential, exact, response.upload, async (uploadId, signal) => (await artifacts.completeBlobUpload({ uploadId }, options(signal))).blob, signal);
        return response.upload!.uploadId;
      } };
  },
  partnerGroupApi(credential, ownerKey, newRequestId, assertCurrent) {
    return createPartnerGroupApi({ rpc: createClient(PartnerGroupService, credentialTransport(credential)), ownerKey, newRequestId, assertCurrent,
      respond: async (interaction, decision, signal) => {
        const result = await this.submit(credential, newRequestId(), create(OperationMutationSchema, { payload: { case: "resolveInteraction", value: {
          interactionId: interaction.interactionId, interactionGeneration: interaction.generation, resolution: { connectionId: credential.connectionId, decision }
        } } }), signal);
        if (result.state === OperationState.FAILED) throw new Error(result.error?.message ?? "The group response failed.");
      } });
  },
  partnerIdentityApi(credential, ownerKey, assertCurrent) {
    return createMobilePartnerIdentityApi(credentialTransport(credential), ownerKey, assertCurrent);
  },
  partnerNetworkApi(credential, ownerKey, assertCurrent) {
    return createMobilePartnerNetworkApi(credentialTransport(credential), ownerKey, assertCurrent);
  },
  savedMemoryApi(credential, assertCurrent) {
    const client = createClient(SettingsService, credentialTransport(credential));
    return { ...createSavedMemoryApi(client, assertCurrent), async settings(signal) {
      assertCurrent(signal);
      const { settings } = await client.getSettings({}, options(signal));
      assertCurrent(signal);
      if (!settings?.memory) throw new Error("Memory settings are unavailable.");
      return settings.memory;
    } };
  },
  partnerMemoryApi(credential, partnerId, ownerKey, assertCurrent) {
    return createPartnerMemoryApi({ rpc: createClient(PartnerService, credentialTransport(credential)),
      partnerId, ownerKey, assertCurrent });
  },
  objectiveRpc(credential, sessionId, generation, assertCurrent) {
    return createMobileObjectiveRpc(createClient(ObjectiveService, credentialTransport(credential)),
      sessionId, generation, assertCurrent);
  },
  collaborationRpc(credential, sessionId, generation, assertCurrent) {
    return createMobileCollaborationRpc(createClient(CollaborationService, credentialTransport(credential)),
      sessionId, generation, assertCurrent);
  },
  previewWorkerExecution(credential, lead, device, signal) {
    return createClient(CollaborationService, credentialTransport(credential)).listCollaborationExecutionTargets({ draftLead: lead, device }, { signal });
  },
  async getPairedWorkerOperation(credential, original, signal) {
    try { return await createClient(CollaborationService, credentialTransport(credential)).getPairedWorkerOperation(original, options(signal)); }
    catch (error) { if (error instanceof ConnectError && error.code === Code.NotFound) return undefined; throw error; }
  },
  async getCollaborationSettings(credential, signal) {
    const value = (await createClient(SettingsService, credentialTransport(credential)).getSettings({}, options(signal))).settings?.collaboration;
    signal?.throwIfAborted();
    if (!value || !value.version?.revision || value.version.revision.value < 1n || !Number.isInteger(value.workerSoftLimit)
      || !Number.isInteger(value.workerHardLimit) || value.workerSoftLimit < 1 || value.workerHardLimit < value.workerSoftLimit
      || value.workerHardLimit > 128 || !Number.isInteger(value.workerIdleReleaseMinutes) || value.workerIdleReleaseMinutes < 0) {
      throw new Error("The collaboration capacity settings are unavailable.");
    }
    return value;
  },
  async getObjectiveDefaults(credential, signal) {
    signal.throwIfAborted();
    const defaults = (await createClient(SettingsService, credentialTransport(credential)).getSettings({}, options(signal))).settings?.objectiveDefaults;
    signal.throwIfAborted();
    return defaults && projectMobileObjectiveLimits(defaults);
  },
  async getServiceOperation(credential, operationId, signal) {
    signal?.throwIfAborted();
    let response;
    try {
      response = await createClient(OperationService, credentialTransport(credential)).getOperation({ operationId }, options(signal));
    } catch (error) {
      if (error instanceof ConnectError && error.code === Code.NotFound) return undefined;
      throw error;
    }
    signal?.throwIfAborted();
    const operation = response.operation;
    // Service managers record requests on the authenticated node without a client connection field.
    if (operation && (operation.operationId !== operationId || operation.connectionId !== "" && operation.connectionId !== credential.connectionId)) {
      throw new Error("The service operation belongs to another owner.");
    }
    return operation;
  },
  partnerConnectionsApi(credential, partnerId, ownerKey, assertCurrent) {
    return createPartnerConnectionsApi({ rpc: createClient(PartnerService, credentialTransport(credential)),
      partnerId, ownerKey, assertCurrent });
  },
  partnerSkillsApi(credential, partnerId, ownerKey, assertCurrent) {
    return createPartnerSkillsApi({ rpc: createClient(PartnerService, credentialTransport(credential)),
      partnerId, ownerKey, assertCurrent });
  },
  partnerImportApi(credential, ownerKey, newRequestId, assertCurrent) {
    return createPartnerImportApi({ rpc: createClient(PartnerImportService, credentialTransport(credential)), ownerKey,
      controllerId: newRequestId(), newRequestId, assertCurrent: () => assertCurrent(new AbortController().signal) });
  },
  partnerHomeApi(credential, ownerKey, assertCurrent) {
    return createPartnerHomeApi({ rpc: createClient(PartnerHomeService, credentialTransport(credential)), ownerKey,
      assertCurrent: () => assertCurrent(new AbortController().signal) });
  },
  async listPartners(credential, signal) {
    const response = await createClient(PartnerService, credentialTransport(credential))
      .listPartners({}, options(signal));
    return projectMobilePartners(response);
  },
  async getPartnerCreationOptions(credential, signal) {
    const [response, modelGroups] = await Promise.all([
      createClient(PartnerService, credentialTransport(credential)).getPartnerDirectory({}, options(signal)),
      listTaskModelGroups(credential, signal).catch(() => undefined)
    ]);
    signal?.throwIfAborted();
    return { ...projectMobilePartnerCreationOptions(response.directory), modelGroups };
  },
  async createPartner(credential, requestId, expectedDirectoryRevision, draft, signal) {
    signal?.throwIfAborted();
    if (!/^[A-Za-z0-9_-]{16,80}$/u.test(requestId) || expectedDirectoryRevision < 1n) throw new Error("A current Partner creation identity is required.");
    try {
      const capabilities = draft.capabilities;
      const response = await createClient(PartnerService, credentialTransport(credential)).createPartner({ requestId,
        expectedDirectoryRevision: { value: expectedDirectoryRevision }, draft: { displayName: draft.displayName,
          description: draft.description,
          ...encodePartnerProfilePreferences(draft),
          avatar: protoPartnerAvatar(draft.avatar), identitySource: draft.identitySource, templateId: draft.templateId,
          usesDirectoryDefaults: draft.usesDirectoryDefaults, ...(draft.usesDirectoryDefaults ? {} : { capabilities: {
            modelChain: capabilities.modelChain.map(route => ({ ...route, ...encodeModelSpeed(route.fastMode) })), permissionMode: mobilePartnerPermissionToProto(capabilities.permissionMode),
            planMode: capabilities.planMode, inputHandoff: capabilities.inputHandoff ?? true } }) } }, options(signal));
      signal?.throwIfAborted();
      projectMobilePartnerCreationOptions(response.directory);
      return projectMobilePartnerCreationResult(response.partner);
    } catch (error) {
      if (error instanceof ConnectError && [Code.InvalidArgument, Code.AlreadyExists].includes(error.code)) {
        throw new MobilePartnerCreationRejected("The Partner creation was rejected. Check the name and fields.");
      }
      throw error;
    }
  },
  async deletePartner(credential, requestId, partnerId, revision, confirmName, keepLocalProject, signal) {
    const response = await createClient(PartnerService, credentialTransport(credential)).deletePartner({ requestId,
      partnerId, expectedRevision: { value: revision }, confirmName, keepLocalProject }, { signal }); signal?.throwIfAborted();
    const deletion = projectPartnerDeletion(response.deletion);
    if (deletion.requestId !== requestId || deletion.partnerId !== partnerId || deletion.keepLocalProject !== keepLocalProject) throw new Error("The Partner deletion owner changed.");
    return deletion;
  },
  async getPartnerDeletion(credential, requestId, signal) {
    const response = await createClient(PartnerService, credentialTransport(credential)).getPartnerDeletion({ requestId }, { signal });
    signal?.throwIfAborted(); const deletion = response.deletion ? projectPartnerDeletion(response.deletion) : undefined;
    if (deletion && (deletion.requestId !== requestId || response.retired)) throw new Error("The Partner deletion result changed.");
    return { ...(deletion ? { deletion } : {}), retired: response.retired };
  },
  async retirePartnerDeletion(credential, requestId, signal) {
    const response = await createClient(PartnerService, credentialTransport(credential)).retirePartnerDeletion({ requestId }, { signal });
    signal?.throwIfAborted(); const deletion = response.deletion ? projectPartnerDeletion(response.deletion) : undefined;
    if (deletion ? deletion.requestId !== requestId || response.retired : !response.retired) throw new Error("The Partner deletion result is invalid.");
    return { ...(deletion ? { deletion } : {}), retired: response.retired };
  },
  async retryPartnerDeletion(credential, requestId, signal) {
    const response = await createClient(PartnerService, credentialTransport(credential)).retryPartnerDeletion({ requestId }, { signal });
    signal?.throwIfAborted(); const deletion = projectPartnerDeletion(response.deletion);
    if (deletion.requestId !== requestId) throw new Error("The Partner deletion owner changed.");
    return deletion;
  },
  async getPartnerRestartControls(credential, partnerId, signal) {
    const response = await createClient(PartnerService, credentialTransport(credential)).getPartnerRestartControls({ partnerId }, { signal });
    signal?.throwIfAborted();
    if (!response.revision || response.revision.value < 1n) throw new Error("The Partner restart controls are invalid.");
    return { revision: response.revision.value, available: response.available };
  },
  async restartPartner(credential, requestId, partnerId, revision, signal) {
    const response = await createClient(PartnerService, credentialTransport(credential)).restartPartner({ requestId,
      partnerId, expectedRevision: { value: revision } }, { signal }); signal?.throwIfAborted();
    const restart = projectPartnerRestart(response.restart);
    if (restart.requestId !== requestId || restart.partnerId !== partnerId) throw new Error("The Partner restart owner changed.");
    return restart;
  },
  async getPartnerRestart(credential, requestId, signal) {
    const response = await createClient(PartnerService, credentialTransport(credential)).getPartnerRestart({ requestId }, { signal });
    signal?.throwIfAborted(); const restart = response.restart ? projectPartnerRestart(response.restart) : undefined;
    if (restart && (restart.requestId !== requestId || response.retired)) throw new Error("The Partner restart result changed.");
    return { ...(restart ? { restart } : {}), retired: response.retired };
  },
  async retirePartnerRestart(credential, requestId, signal) {
    const response = await createClient(PartnerService, credentialTransport(credential)).retirePartnerRestart({ requestId }, { signal });
    signal?.throwIfAborted(); const restart = response.restart ? projectPartnerRestart(response.restart) : undefined;
    if (restart ? restart.requestId !== requestId || response.retired : !response.retired) throw new Error("The Partner restart result is invalid.");
    return { ...(restart ? { restart } : {}), retired: response.retired };
  },
  async retryPartnerRestart(credential, requestId, signal) {
    const response = await createClient(PartnerService, credentialTransport(credential)).retryPartnerRestart({ requestId }, { signal });
    signal?.throwIfAborted(); const restart = projectPartnerRestart(response.restart);
    if (restart.requestId !== requestId) throw new Error("The Partner restart owner changed.");
    return restart;
  },
  async getPartnerCreation(credential, requestId, signal) {
    signal?.throwIfAborted();
    if (!/^[A-Za-z0-9_-]{16,80}$/u.test(requestId)) throw new Error("A retained Partner creation identity is required.");
    try {
      const response = await createClient(PartnerService, credentialTransport(credential)).getPartnerCreation({ requestId }, options(signal));
      signal?.throwIfAborted();
      return projectMobilePartnerCreationResult(response.partner);
    } catch (error) {
      if (error instanceof ConnectError && error.code === Code.NotFound) return { kind: "absent" };
      throw error;
    }
  },
  async retirePartnerCreation(credential, requestId, signal) {
    signal?.throwIfAborted();
    if (!/^[A-Za-z0-9_-]{16,80}$/u.test(requestId)) throw new Error("A retained Partner creation identity is required.");
    const response = await createClient(PartnerService, credentialTransport(credential)).retirePartnerCreation({ requestId }, options(signal));
    signal?.throwIfAborted();
    if (response.retired && !response.partner) return { kind: "retired" };
    if (!response.retired && response.partner) return projectMobilePartnerCreationResult(response.partner);
    throw new Error("The Joko node returned an ambiguous Partner creation retirement.");
  },
  async setPartnerPinned(credential, partnerId, revision, pinned, signal) {
    if (!validMobilePartnerId(partnerId) || revision < 1n) throw new Error("Select a current Partner.");
    const response = await createClient(PartnerService, credentialTransport(credential))
      .setPartnerPinned({ partnerId, expectedRevision: { value: revision }, pinned }, options(signal));
    signal.throwIfAborted();
    const partner = response.partner && projectMobilePartnerProfile(response.partner);
    if (!response.directory || !partner || partner.partnerId !== partnerId || partner.revision !== revision
      || partner.lifecycle === "archived" || !!partner.pinnedAt !== pinned) throw new Error("The Partner pin could not be confirmed.");
  },
  async listPartnerCatalog(credential, signal) {
    const response = await createClient(PartnerService, credentialTransport(credential))
      .listPartners({}, options(signal));
    return projectMobilePartnerCatalog(response);
  },
  async acknowledgePartnerReply(credential, row, signal) {
    if (!isViewedPartnerReply(row) || !validMobilePartnerId(row.partnerId)) {
      throw new Error("A valid Partner, original task, generation and reply cursor are required.");
    }
    const throughCursor = BigInt(row.throughCursor);
    const response = await createClient(PartnerService, credentialTransport(credential)).acknowledgePartnerReply({
      partnerId: row.partnerId, canonicalSessionId: row.canonicalSessionId,
      expectedRuntimeGeneration: BigInt(row.expectedRuntimeGeneration), throughCursor
    }, options(signal));
    return projectMobilePartnerReadResponse(row.partnerId, throughCursor, response);
  },
  async getPartnerProfileOptions(credential, signal) {
    const [response, modelGroups] = await Promise.all([
      createClient(PartnerService, credentialTransport(credential)).getPartnerDirectory({}, options(signal)),
      listTaskModelGroups(credential, signal).catch(() => undefined)
    ]);
    signal?.throwIfAborted();
    return { ...projectMobilePartnerProfileOptions(response.directory), modelGroups };
  },
  async updatePartnerProfile(credential, partnerId, expectedRevision, draft, signal) {
    if (!validMobilePartnerId(partnerId) || expectedRevision < 1n) throw new Error("Select a current Partner profile.");
    const response = await createClient(PartnerService, credentialTransport(credential))
      .updatePartner({ partnerId, expectedRevision: { value: expectedRevision }, patch: {
        ...encodePartnerProfilePreferences(draft),
        displayName: draft.displayName, description: draft.description, identitySource: draft.identitySource,
        taskModelPreference: draft.taskModelOverride === undefined ? { case: "inheritTaskModel", value: true }
          : { case: "taskModelOverride", value: { ...draft.taskModelOverride, ...encodeModelSpeed(draft.taskModelOverride.fastMode) } },
        ...(typeof draft.avatar === "string" || "base64" in draft.avatar ? { avatar: protoPartnerAvatar(draft.avatar) } : {}),
        usesDirectoryDefaults: draft.usesDirectoryDefaults,
        ...(draft.usesDirectoryDefaults ? {} : { modelChain: { routes: draft.capabilities.modelChain.map(route => ({ ...route, ...encodeModelSpeed(route.fastMode) })) },
          permissionMode: mobilePartnerPermissionToProto(draft.capabilities.permissionMode),
          planMode: draft.capabilities.planMode, inputHandoff: draft.capabilities.inputHandoff ?? true })
      } }, options(signal));
    const partner = projectMobilePartnerProfileUpdate(partnerId, expectedRevision, response);
    if (typeof draft.avatar === "string" ? partner.avatar !== draft.avatar
      : "base64" in draft.avatar && (typeof partner.avatar === "string"
        || partner.avatar.sha256 !== await mobileBlobSha256(base64Decode(draft.avatar.base64)))) {
      throw new Error("The Partner avatar update could not be confirmed.");
    }
    signal?.throwIfAborted();
    return partner;
  },
  async resumePartner(credential, partnerId, expectedRevision, signal) {
    if (!validMobilePartnerId(partnerId) || expectedRevision < 1n) throw new Error("Select a current paused Partner.");
    const response = await createClient(PartnerService, credentialTransport(credential))
      .setPartnerLifecycle({ partnerId, expectedRevision: { value: expectedRevision }, lifecycle: PartnerLifecycle.ACTIVE }, options(signal));
    signal?.throwIfAborted();
    if (!response.partner) throw new Error("The Partner resume returned no profile.");
    const partner = projectMobilePartnerProfile(response.partner);
    if (partner.partnerId !== partnerId || partner.lifecycle !== "active" || partner.revision <= expectedRevision) {
      throw new Error("The Partner resume could not be confirmed.");
    }
    return partner;
  },
  async readPartnerAvatar(credential, partner, signal) {
    signal?.throwIfAborted();
    const image = partner.avatar;
    if (typeof image === "string" || !validMobilePartnerId(partner.partnerId) || partner.revision < 1n) throw new Error("Select a current Partner image.");
    const response = await createClient(PartnerService, credentialTransport(credential))
      .readPartnerAvatar({ partnerId: partner.partnerId, expectedRevision: { value: partner.revision }, sha256: image.sha256 }, options(signal));
    signal?.throwIfAborted();
    if (!response.image || response.image.sha256 !== image.sha256 || response.image.mimeType !== image.mimeType
      || response.image.byteLength !== BigInt(image.byteLength) || response.content.length !== image.byteLength
      || await mobileBlobSha256(response.content) !== image.sha256) throw new Error("The Partner image response could not be verified.");
    signal?.throwIfAborted();
    return `data:${image.mimeType};base64,${base64Encode(response.content)}`;
  },
  async readPartnerWorkingStatus(credential, partnerId, status, locale, signal) {
    signal?.throwIfAborted();
    if (!validMobilePartnerId(partnerId)) throw new Error("A valid Partner is required.");
    const response = await createClient(PartnerService, credentialTransport(credential)).readPartnerWorkingStatus({
      partnerId, sessionId: status.sessionId, generation: status.generation, runId: status.runId,
      attemptId: status.attemptId, phase: toPartnerWorkingPhase(status.phase), locale
    }, options(signal));
    signal?.throwIfAborted();
    if (!response.workingStatus) return undefined;
    const value = projectMobilePartnerWorkingStatus(response.workingStatus);
    if (value.phase !== status.phase || workingStatusTurnKey(value) !== workingStatusTurnKey(status)) {
      throw new Error("The Partner working response belongs to another turn.");
    }
    return response.workingStatus.caption.trim() || undefined;
  },
  async listPartnerSessions(credential, partnerId, signal) {
    if (!validMobilePartnerId(partnerId)) throw new Error("A valid Partner is required.");
    return createClient(PartnerService, credentialTransport(credential))
      .listPartnerSessions({ partnerId }, options(signal));
  },
  async listPartnerTaskOutputs(credential, partnerId, signal) {
    if (!validMobilePartnerId(partnerId)) throw new Error("A valid Partner is required.");
    signal?.throwIfAborted();
    const response = await createClient(PartnerService, credentialTransport(credential))
      .listPartnerTaskOutputs({ partnerId }, options(signal));
    signal?.throwIfAborted();
    return projectMobilePartnerTaskOutputs(response, partnerId);
  },
  async controlPartnerSessionTask(credential, requestId, partnerId, partnerRevision, task, action, signal) {
    if (task.partnerId !== partnerId) throw new Error("The independent task belongs to another Partner.");
    const response = await createClient(PartnerService, credentialTransport(credential)).controlPartnerSessionTask({ requestId,
      partnerId, taskId: task.id, expectedPartnerRevision: { value: partnerRevision }, expectedTaskRevision: { value: task.revision }, action: partnerSessionTaskAction(action) }, options(signal));
    if (!response.task || response.task.id !== task.id) throw new Error("The task control response is inconsistent.");
    return projectPartnerSessionTask(response.task, partnerId);
  },
  async retryPartnerInitialization(credential, partnerId, expectedRevision, signal) {
    if (!validMobilePartnerId(partnerId) || expectedRevision < 1n) throw new Error("Select a current Partner initialization.");
    const response = await createClient(PartnerService, credentialTransport(credential))
      .retryPartnerInitialization({ partnerId, expectedRevision: { value: expectedRevision } }, options(signal));
    return projectMobilePartnerInitializationRetry(partnerId, expectedRevision, response);
  },
  async listExtensions(credential, signal) {
    const client = createClient(ExtensionService, credentialTransport(credential));
    const requestSignal = signal ?? new AbortController().signal;
    return collectMobileExtensionCatalog(async (pageToken, catalogSignal) => {
      const response = await client.listExtensions({
        installed: true,
        query: "",
        page: { pageSize: 500, pageToken }
      }, options(catalogSignal));
      catalogSignal.throwIfAborted();
      const totalSize = response.page?.totalSize;
      if (response.catalogRevision === undefined || response.page === undefined
        || totalSize === undefined || totalSize > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error("The Joko node did not return valid Extension catalog page metadata.");
      }
      return {
        revision: response.catalogRevision.value,
        recoveredFromCorruption: response.recoveredFromCorruption,
        extensions: response.extensions,
        nextPageToken: response.page.nextPageToken,
        totalSize: Number(totalSize)
      };
    }, requestSignal);
  },
  extensionTaskApi(credential) { return createClient(ExtensionTaskService, credentialTransport(credential)); },
  extensionSettingsApi(credential) { return createClient(ExtensionService, credentialTransport(credential)); },
  extensionOAuthApi(credential) { return createClient(ExtensionOAuthService, credentialTransport(credential)); },
  extensionConnectionsApi(credential) { return createClient(ExtensionNetworkService, credentialTransport(credential)); },
  async uploadPrivateExtensionInput(credential, ticket, value, signal) {
    signal.throwIfAborted();
    const bytes = new TextEncoder().encode(value);
    try {
      const expiry = ticket.expiresAt ? Number(ticket.expiresAt.seconds) * 1000 + Math.floor(ticket.expiresAt.nanos / 1_000_000) : 0;
      if (!validExtensionSetupIdentity(ticket.ticketId) || bytes.byteLength === 0 || bytes.byteLength > 64 * 1024
        || BigInt(bytes.byteLength) > ticket.maximumBytes || !Number.isSafeInteger(expiry) || expiry <= Date.now()) throw new Error("The private plugin input channel is unavailable.");
      const endpoint = authorizedExtensionCredentialEndpoint(credential.origin, ticket.relativeEndpoint);
      const response = await createConnectionFetch(credential)(endpoint, { method: "PUT", body: bytes, signal, cache: "no-store",
        headers: { authorization: `Bearer ${credential.authKey}`, "content-type": "text/plain; charset=utf-8" } });
      signal.throwIfAborted(); if (!response.ok) throw new Error("The private plugin input could not be uploaded.");
      await response.body?.cancel(); return ticket.ticketId;
    } finally { bytes.fill(0); }
  },
  async getExtension(credential, extensionId, signal) {
    if (!/^extension_[a-f0-9]{32}$/u.test(extensionId)) throw new Error("A current Extension is required.");
    const response = await createClient(ExtensionService, credentialTransport(credential))
      .getExtension({ extensionId }, options(signal));
    signal?.throwIfAborted();
    if (response.catalogRevision?.value === undefined || response.catalogRevision.value < 0n
      || response.extension === undefined || response.extension.extensionId !== extensionId) {
      throw new Error("The Joko node returned a mismatched Extension detail.");
    }
    const extension = projectMobileExtension(response.extension);
    return extension;
  },
  async browseExtensions(credential, signal) {
    const client = createClient(ExtensionService, credentialTransport(credential));
    return collectMobileExtensionCatalog(async (pageToken, catalogSignal) => {
      const response = await client.listExtensions({ query: "", page: { pageSize: 500, pageToken } }, options(catalogSignal));
      catalogSignal.throwIfAborted();
      const total = response.page?.totalSize;
      if (!response.catalogRevision || !response.page || total === undefined || total > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error("The Joko node returned invalid Extension catalog metadata.");
      }
      return { revision: response.catalogRevision.value, recoveredFromCorruption: response.recoveredFromCorruption,
        extensions: response.extensions, nextPageToken: response.page.nextPageToken, totalSize: Number(total) };
    }, signal ?? new AbortController().signal, "all");
  },
  async getExtensionPackagePreview(credential, expected, backendId, signal) {
    const response = await createClient(ExtensionService, credentialTransport(credential)).getExtensionPackagePreview({
      extensionId: expected.extensionId, expectedRevision: { value: expected.revision }, backendId
    }, options(signal));
    signal?.throwIfAborted();
    if (!response.preview) throw new Error("The Joko node returned an empty Extension package preview.");
    return projectMobileExtensionPackagePreview(response.preview, expected, backendId);
  },
  async getExtensionForRuntime(credential, extensionId, sessionId, signal) {
    if (!/^extension_[a-f0-9]{32}$/u.test(extensionId)) throw new Error("A current Extension is required.");
    if (!/^[a-zA-Z0-9_-]{1,128}$/u.test(sessionId)) throw new Error("A current task runtime is required.");
    const response = await createClient(ExtensionService, credentialTransport(credential))
      .getExtension({ extensionId, sessionId }, options(signal));
    signal?.throwIfAborted();
    if (response.catalogRevision?.value === undefined || response.catalogRevision.value < 0n
      || response.extension === undefined || response.extension.extensionId !== extensionId) {
      throw new Error("The Joko node returned a mismatched Extension detail.");
    }
    const extension = projectMobileExtension(response.extension);
    if (!extension.installed) throw new Error("The selected Extension is no longer installed on this Joko node.");
    return extension;
  },
  async openExtensionMainView(credential, extensionId, expectedRevision, signal) {
    if (!/^extension_[a-f0-9]{32}$/u.test(extensionId) || expectedRevision < 1n) {
      throw new Error("A current Extension main view is required.");
    }
    const response = await createClient(ExtensionService, credentialTransport(credential))
      .openExtensionMainView({ extensionId, expectedRevision: { value: expectedRevision } }, options(signal));
    signal?.throwIfAborted();
    if (response.surface === undefined) throw new Error("The Joko node returned an empty Extension main-view surface.");
    const surface = projectMobileExtensionMainViewSurface(response.surface, credential.origin);
    if (surface.extensionId !== extensionId) throw new Error("The Joko node returned a mismatched Extension main-view surface.");
    return surface;
  },
  readExtensionMainViewResource: readMobileExtensionMainViewResource,
  async getExtensionMainViewSurface(credential, surfaceId, signal, keepAlive) {
    if (!/^extension_surface_[a-f0-9]{32}$/u.test(surfaceId)) {
      throw new Error("A current Extension main-view surface is required.");
    }
    const response = await createClient(ExtensionService, credentialTransport(credential))
      .getExtensionMainViewSurface({ surfaceId }, { signal, ...(keepAlive ? { headers: { [EXTENSION_MAIN_VIEW_KEEPALIVE_HEADER]: "1" } } : {}) });
    signal?.throwIfAborted();
    if (response.surface === undefined) throw new Error("The Joko node returned an empty Extension main-view probe.");
    const surface = projectMobileExtensionMainViewSurface(response.surface, credential.origin);
    if (surface.surfaceId !== surfaceId) throw new Error("The Joko node returned a mismatched Extension main-view probe.");
    return surface;
  },
  async closeExtensionMainView(credential, surfaceId, signal) {
    if (!/^extension_surface_[a-f0-9]{32}$/u.test(surfaceId)) {
      throw new Error("A current Extension main-view surface is required.");
    }
    const response = await createClient(ExtensionService, credentialTransport(credential))
      .closeExtensionMainView({ surfaceId }, options(signal));
    signal?.throwIfAborted();
    return response.closed;
  },
  async getExtensionLibraryOverview(credential, extensionId, expectedRevision, signal) {
    assertExtensionLibraryAuthority(extensionId, expectedRevision);
    const response = await createClient(ExtensionService, credentialTransport(credential))
      .getExtensionLibraryOverview({ extensionId, expectedRevision: { value: expectedRevision } }, options(signal));
    signal?.throwIfAborted();
    if (response.library === undefined) throw new Error("The Joko node returned an empty Extension Library overview.");
    return projectMobileExtensionLibraryOverview(response.library, extensionId);
  },
  async openExtensionLibrary(credential, extensionId, expectedRevision, surfaceId, signal) {
    assertExtensionLibraryAuthority(extensionId, expectedRevision);
    if (!/^extension_surface_[a-f0-9]{32}$/u.test(surfaceId)) throw new Error("A current Extension Library surface is required.");
    const client = createClient(ExtensionService, credentialTransport(credential));
    const response = await client.openExtensionLibrary({ extensionId, expectedRevision: { value: expectedRevision }, surfaceId }, options(signal));
    try {
      signal?.throwIfAborted();
      if (response.library === undefined) throw new Error("The Joko node returned an empty Extension Library session.");
      return projectMobileExtensionLibrarySession(response.library, extensionId);
    } catch (error) {
      if (/^library_session_[a-f0-9]{32}$/u.test(response.library?.sessionId ?? "")) {
        void client.closeExtensionLibrary({ sessionId: response.library!.sessionId }, { timeoutMs: 5_000 }).catch(() => undefined);
      }
      throw error;
    }
  },
  async callExtensionLibrary(credential, sessionId, call, signal, source) {
    if (!/^library_session_[a-f0-9]{32}$/u.test(sessionId)) throw new Error("A current Extension Library session is required.");
    let tag: string | null = null;
    const response = await createClient(ExtensionService, credentialTransport(credential))
      .callExtensionLibrary({ sessionId, call: mapMobileExtensionLibraryCall(call) }, source === undefined ? options(signal) : {
        ...options(signal), headers: { "if-match": source.tag }, onHeader: headers => { tag = headers.get("etag"); }
      });
    signal?.throwIfAborted();
    if (response.result === undefined) throw new Error("The Joko node returned an empty Extension Library call result.");
    const result = projectMobileExtensionLibraryCallResult(response.result);
    assertMobileExtensionLibraryCallResult(result, call);
    if (source !== undefined) {
      if (tag === null || !/^"[a-f0-9]{64}"$/u.test(tag) || source.tag !== "*" && source.tag !== tag) {
        throw new Error("The Joko node could not verify the Extension Library video source.");
      }
      source.capture?.(tag);
    }
    return result;
  },
  async closeExtensionLibrary(credential, sessionId, signal) {
    if (!/^library_session_[a-f0-9]{32}$/u.test(sessionId)) throw new Error("A current Extension Library session is required.");
    const response = await createClient(ExtensionService, credentialTransport(credential))
      .closeExtensionLibrary({ sessionId }, { ...options(signal), timeoutMs: 5_000 });
    signal?.throwIfAborted();
    return response.closed;
  },
  async validateExtensionLibraryLocation(credential, extensionId, expectedRevision, candidate, signal) {
    assertExtensionLibraryAuthority(extensionId, expectedRevision);
    const exactCandidate = normalizeMobileExtensionLibraryCandidate(candidate);
    const response = await createClient(ExtensionService, credentialTransport(credential))
      .validateExtensionLibraryLocation({
        extensionId,
        expectedRevision: { value: expectedRevision },
        candidate: exactCandidate
      }, options(signal));
    signal?.throwIfAborted();
    if (response.validation === undefined) {
      throw new Error("The Joko node returned an empty Extension Library location validation.");
    }
    return projectMobileExtensionLibraryLocationValidation(response.validation);
  },
  async relocateExtensionLibrary(credential, extensionId, expectedRevision, destination, signal) {
    assertExtensionLibraryAuthority(extensionId, expectedRevision);
    const candidate = destination.kind === "custom"
      ? normalizeMobileExtensionLibraryCandidate(destination.candidate)
      : undefined;
    const response = await createClient(ExtensionService, credentialTransport(credential))
      .relocateExtensionLibrary({
        extensionId,
        expectedRevision: { value: expectedRevision },
        destinationKind: destination.kind === "default"
          ? ExtensionLibraryLocationKind.DEFAULT
          : ExtensionLibraryLocationKind.CUSTOM,
        ...(candidate === undefined ? {} : { candidate })
      }, options(signal));
    signal?.throwIfAborted();
    if (response.location === undefined || !Number.isSafeInteger(response.files) || response.files < 0
      || response.bytes < 0n
      || response.migrationId !== undefined && !/^library_migration_[a-f0-9]{32}$/u.test(response.migrationId)
      || response.graceId !== undefined && !/^library_grace_[a-f0-9]{32}$/u.test(response.graceId)) {
      throw new Error("The Joko node returned an invalid Extension Library relocation result.");
    }
    projectMobileExtensionLibraryLocation(response.location);
    projectMobileExtensionLibraryWarnings(response.warnings);
  },
  async rebindExtensionLibrary(credential, extensionId, expectedRevision, candidate, signal) {
    assertExtensionLibraryAuthority(extensionId, expectedRevision);
    const exactCandidate = normalizeMobileExtensionLibraryCandidate(candidate);
    const response = await createClient(ExtensionService, credentialTransport(credential))
      .rebindExtensionLibrary({
        extensionId,
        expectedRevision: { value: expectedRevision },
        candidate: exactCandidate
      }, options(signal));
    signal?.throwIfAborted();
    if (response.location === undefined) throw new Error("The Joko node returned an empty Extension Library rebind result.");
    projectMobileExtensionLibraryLocation(response.location);
    projectMobileExtensionLibraryWarnings(response.warnings);
  },
  async unbindExtensionLibrary(credential, extensionId, expectedRevision, signal) {
    assertExtensionLibraryAuthority(extensionId, expectedRevision);
    const response = await createClient(ExtensionService, credentialTransport(credential))
      .unbindExtensionLibrary({ extensionId, expectedRevision: { value: expectedRevision } }, options(signal));
    signal?.throwIfAborted();
    if (response.detachedPath !== undefined && (response.detachedPath.trim().length === 0
      || response.detachedPath.length > 32_768 || response.detachedPath.includes("\0")
      || response.detachedPath.includes("\r") || response.detachedPath.includes("\n"))) {
      throw new Error("The Joko node returned an invalid detached Extension Library path.");
    }
  },
  async repairExtensionLibraryState(credential, signal) {
    const response = await createClient(ExtensionService, credentialTransport(credential))
      .repairExtensionLibraryState({}, options(signal));
    signal?.throwIfAborted();
    if (!Number.isSafeInteger(response.bindings) || response.bindings < 0
      || !Number.isSafeInteger(response.trash) || response.trash < 0) {
      throw new Error("The Joko node returned an invalid Extension Library repair result.");
    }
  },
  async repairExtensionLibraryMetadata(credential, extensionId, expectedRevision, signal) {
    assertExtensionLibraryAuthority(extensionId, expectedRevision);
    const response = await createClient(ExtensionService, credentialTransport(credential))
      .repairExtensionLibraryMetadata({ extensionId, expectedRevision: { value: expectedRevision } }, options(signal));
    signal?.throwIfAborted();
    if (response.library === undefined) throw new Error("The Joko node returned an empty repaired Extension Library.");
    projectMobileExtensionLibraryOverview(response.library, extensionId);
  },
  async trashExtensionLibrary(credential, extensionId, expectedRevision, confirmation, signal) {
    assertExtensionLibraryAuthority(extensionId, expectedRevision);
    assertExtensionLibraryConfirmation(confirmation);
    const response = await createClient(ExtensionService, credentialTransport(credential))
      .trashExtensionLibrary({
        extensionId,
        expectedRevision: { value: expectedRevision },
        confirmation
      }, options(signal));
    signal?.throwIfAborted();
    if (response.trash === undefined) throw new Error("The Joko node returned an empty Extension Library trash record.");
    projectMobileExtensionLibraryTrash(response.trash, extensionId);
  },
  async listExtensionLibraryTrash(credential, extensionId, signal) {
    if (!/^extension_[a-f0-9]{32}$/u.test(extensionId)) throw new Error("A current Extension Library is required.");
    const response = await createClient(ExtensionService, credentialTransport(credential))
      .listExtensionLibraryTrash({ extensionId }, options(signal));
    signal?.throwIfAborted();
    return projectMobileExtensionLibraryTrashList(response.trash, extensionId);
  },
  async restoreExtensionLibraryTrash(credential, extensionId, trashId, confirmation, destination, signal) {
    if (!/^extension_[a-f0-9]{32}$/u.test(extensionId) || !/^library_trash_[a-f0-9]{32}$/u.test(trashId)) {
      throw new Error("A current Extension Library trash record is required.");
    }
    assertExtensionLibraryConfirmation(confirmation);
    const response = await createClient(ExtensionService, credentialTransport(credential))
      .restoreExtensionLibraryTrash({
        trashId,
        confirmation,
        destinationKind: destination === "default"
          ? ExtensionLibraryLocationKind.DEFAULT
          : ExtensionLibraryLocationKind.UNSPECIFIED
      }, options(signal));
    signal?.throwIfAborted();
    if (response.extensionId !== extensionId || response.location === undefined) {
      throw new Error("The Joko node returned a mismatched Extension Library restore result.");
    }
    projectMobileExtensionLibraryLocation(response.location);
  },
  async purgeExtensionLibraryTrash(credential, extensionId, trashId, confirmation, signal) {
    if (!/^extension_[a-f0-9]{32}$/u.test(extensionId) || !/^library_trash_[a-f0-9]{32}$/u.test(trashId)) {
      throw new Error("A current Extension Library trash record is required.");
    }
    assertExtensionLibraryConfirmation(confirmation);
    const response = await createClient(ExtensionService, credentialTransport(credential))
      .purgeExtensionLibraryTrash({ trashId, confirmation }, options(signal));
    signal?.throwIfAborted();
    if (!response.purged) throw new Error("The Extension Library trash record was not purged.");
  },
  async listExtensionLibraryGrace(credential, extensionId, signal) {
    if (!/^extension_[a-f0-9]{32}$/u.test(extensionId)) throw new Error("A current Extension Library is required.");
    const response = await createClient(ExtensionService, credentialTransport(credential))
      .listExtensionLibraryGrace({ extensionId }, options(signal));
    signal?.throwIfAborted();
    return projectMobileExtensionLibraryGraceList(response.grace, extensionId);
  },
  async rollbackExtensionLibrary(credential, extensionId, expectedRevision, graceId, signal) {
    assertExtensionLibraryAuthority(extensionId, expectedRevision);
    if (!/^library_grace_[a-f0-9]{32}$/u.test(graceId)) {
      throw new Error("A current Extension Library grace record is required.");
    }
    const response = await createClient(ExtensionService, credentialTransport(credential))
      .rollbackExtensionLibrary({
        extensionId,
        expectedRevision: { value: expectedRevision },
        graceId
      }, options(signal));
    signal?.throwIfAborted();
    if (response.graceId !== graceId || response.location === undefined) {
      throw new Error("The Joko node returned a mismatched Extension Library rollback result.");
    }
    projectMobileExtensionLibraryLocation(response.location);
  },
  async uploadExtensionSetupCredential(credential, extensionId, attemptId, fieldId, kind, secret, signal) {
    signal?.throwIfAborted();
    if (!/^extension_[a-f0-9]{32}$/u.test(extensionId)
      || !validExtensionSetupIdentity(attemptId) || !validExtensionSetupIdentity(fieldId)) {
      throw new Error("A current Extension setup field is required.");
    }
    const credentialKind = kind === "oauth" ? CredentialKind.OAUTH
      : kind === "headerSecret" ? CredentialKind.HEADER_SECRET
        : kind === "apiKey" ? CredentialKind.API_KEY
          : undefined;
    if (credentialKind === undefined) throw new Error("A supported Extension credential kind is required.");
    const bytes = new TextEncoder().encode(secret);
    try {
      if (bytes.byteLength === 0 || bytes.byteLength > 64 * 1024 || secret.includes("\0")) {
        throw new Error("The Extension credential input is invalid.");
      }
      const response = await createClient(ExtensionService, credentialTransport(credential))
        .beginExtensionSetupCredentialUpload({ extensionId, attemptId, fieldId, kind: credentialKind }, options(signal));
      signal?.throwIfAborted();
      const ticket = response.ticket;
      if (!ticket || !validExtensionSetupIdentity(ticket.ticketId)
        || ticket.maximumBytes <= 0n
        || BigInt(bytes.byteLength) > ticket.maximumBytes || ticket.expiresAt === undefined) {
        throw new Error("The Extension credential channel is unavailable.");
      }
      const expirySeconds = Number(ticket.expiresAt.seconds);
      if (!Number.isSafeInteger(expirySeconds) || expirySeconds < 0
        || !Number.isInteger(ticket.expiresAt.nanos) || ticket.expiresAt.nanos < 0
        || ticket.expiresAt.nanos >= 1_000_000_000) {
        throw new Error("The Extension credential channel returned an invalid expiry.");
      }
      if ((expirySeconds * 1_000 + Math.floor(ticket.expiresAt.nanos / 1_000_000)) <= Date.now()) {
        throw new Error("The Extension credential channel has expired.");
      }
      const endpoint = authorizedExtensionCredentialEndpoint(credential.origin, ticket.relativeEndpoint);
      const upload = await createConnectionFetch(credential)(endpoint, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${credential.authKey}`,
          "content-type": "application/octet-stream"
        },
        body: bytes,
        cache: "no-store",
        signal
      });
      signal?.throwIfAborted();
      if (!upload.ok) throw new Error(`Extension credential upload failed (${upload.status}).`);
      return ticket.ticketId;
    } finally {
      bytes.fill(0);
    }
  },
  async listPartnerPrivateThreads(credential, partnerId, signal) {
    if (!validMobilePartnerId(partnerId)) throw new Error("A valid Partner is required.");
    const response = await createClient(PartnerService, credentialTransport(credential))
      .listPartnerPrivateThreads({ partnerId }, options(signal));
    return projectMobilePrivateThreads(partnerId, response);
  },
  async getPartnerPrivateThread(credential, partnerId, threadId, signal) {
    if (!validMobilePartnerId(partnerId) || !validMobilePartnerId(threadId)) {
      throw new Error("A valid Partner and private thread are required.");
    }
    const response = await createClient(PartnerService, credentialTransport(credential))
      .getPartnerPrivateThread({ partnerId, threadId }, options(signal));
    return projectMobilePrivateDetail(partnerId, threadId, response);
  },
  async markPartnerPrivateThreadRead(credential, partnerId, threadId, throughSequence, maximumSequence, signal) {
    if (!validMobilePartnerId(partnerId) || !validMobilePartnerId(threadId)
      || !Number.isSafeInteger(throughSequence) || throughSequence < 1
      || !Number.isSafeInteger(maximumSequence) || throughSequence > maximumSequence) {
      throw new Error("A visible private message is required before marking it read.");
    }
    const response = await createClient(PartnerService, credentialTransport(credential))
      .markPartnerPrivateThreadRead({ partnerId, threadId, throughSequence: BigInt(throughSequence) }, options(signal));
    return projectMobilePrivateReadResponse(partnerId, threadId, response, throughSequence, maximumSequence);
  },
  async acknowledgeViewedPartnerPrivateThread(credential, row, signal) {
    const receipt = await acknowledgeViewedPartnerPrivateThread(createClient(PartnerService, credentialTransport(credential)), row, signal);
    return projectMobilePrivateReadState(row.partnerId, row.threadId, receipt, Number.MAX_SAFE_INTEGER);
  },
  async getMobilePushCapability(rawOrigin, signal, platform = "ios") {
    const origin = normalizeNodeOrigin(rawOrigin);
    const provider = platform === "android_direct" ? MobilePushProvider.ANDROID_DIRECT
      : platform === "android" ? MobilePushProvider.FCM : MobilePushProvider.APNS;
    const capability = (await createClient(ConnectionService, transport(origin))
      .getMobilePushCapability({ provider }, options(signal))).capability;
    if (!capability || capability.provider !== provider) {
      throw new Error("The Joko node returned an invalid mobile push capability.");
    }
    const reason = capability.unavailableReasonCode;
    if (reason && !/^[A-Z0-9_]{1,64}$/u.test(reason)) {
      throw new Error("The Joko node returned an invalid mobile push capability reason.");
    }
    if (capability.supported && reason) {
      throw new Error("The Joko node returned an incoherent mobile push capability.");
    }
    return { supported: capability.supported, ...(reason ? { unavailableReasonCode: reason } : {}) };
  },
  async registerMobilePush(credential, input, signal) {
    if (input.expectedDeviceRevision < 1n) throw new Error("A current Device revision is required for mobile push.");
    const ticket = normalizedMobilePushTicket(input.ticket);
    if (ticket.serverId !== credential.serverId) throw new Error("The mobile push ticket belongs to another Joko node.");
    const environment = wireMobilePushEnvironment(input.environment);
    const provider = input.environment === "android_direct" ? MobilePushProvider.ANDROID_DIRECT
      : input.environment === "fcm" ? MobilePushProvider.FCM : MobilePushProvider.APNS;
    const locale = wireMobilePushLocale(input.locale);
    const previewEnabled = input.previewEnabled === true, groupPreviewEnabled = input.groupPreviewEnabled === true;
    const response = await createClient(ConnectionService, credentialTransport(credential)).registerMobilePush({
      connectionId: credential.connectionId,
      deviceId: credential.deviceId,
      expectedDeviceRevision: input.expectedDeviceRevision,
      provider,
      environment,
      locale,
      deviceToken: normalizedMobilePushToken(input.deviceToken),
      registrationId: ticket.registrationId,
      revocationSecret: ticket.secret,
      previewEnabled, groupPreviewEnabled
    }, options(signal));
    const registration = response.registration;
    const returnedTicket = response.revocationTicket;
    const expiresAt = safeCatalogTimestamp(registration?.expiresAt);
    const revision = registration?.version?.revision?.value ?? 0n;
    if (!registration || !returnedTicket || expiresAt === undefined || expiresAt < 1 || revision < 1n
      || registration.registrationId !== ticket.registrationId
      || registration.connectionId !== credential.connectionId || registration.deviceId !== credential.deviceId
      || registration.provider !== provider || registration.environment !== environment
      || registration.locale !== locale || registration.previewEnabled !== previewEnabled
      || registration.groupPreviewEnabled !== groupPreviewEnabled || returnedTicket.serverId !== ticket.serverId
      || returnedTicket.registrationId !== ticket.registrationId || returnedTicket.secret !== ticket.secret) {
      throw new Error("The Joko node returned an invalid mobile push registration.");
    }
    return {
      registrationId: registration.registrationId,
      connectionId: registration.connectionId,
      deviceId: registration.deviceId,
      environment: input.environment,
      locale: input.locale,
      expiresAt,
      revision,
      ticket
    };
  },
  async prepareMobileNotification(credential, signal) {
    if (!credential.endpointPublicKey || !credential.transportKind || credential.transportKind === 'https') return;
    const route = trustedEndpointTransport(credential.origin, credential.endpointPublicKey, credential.transportKind);
    if (!route || route.kind === 'http-connect' || route.kind === 'iroh' && route.mobileMode === 'native') return;
    await (await import('./mobile-linkspan-runtime')).prepareAndroidNotificationRenderer(route.kind, signal);
  },
  async readMobileNotification(credential, input, signal) {
    const clients = credential.transportKind && credential.transportKind !== 'https'
      ? (await import('./mobile-linkspan-runtime')).androidNotificationClients(signal) : undefined;
    const { notification } = await createClient(ConnectionService, credentialTransport(credential, clients)).readMobileNotification(input, options(signal));
    return notification;
  },
  async unregisterMobilePush(rawOrigin, route, rawTicket, signal) {
    const origin = normalizeNodeOrigin(rawOrigin);
    const ticket = normalizedMobilePushTicket(rawTicket);
    const endpointPublicKey = route.kind === "pinned" ? normalizeEndpointPublicKey(route.endpointPublicKey) : undefined;
    const currentPin = trustedEndpointPublicKey(origin);
    if (currentPin !== undefined && currentPin !== endpointPublicKey
      || endpointPublicKey === undefined && !allowsUnpinnedEndpoint(origin)) throw new EndpointTrustError();
    assertTrustedEndpointServerId(origin, ticket.serverId);
    const endpointTransport = route.kind === "pinned" ? route.endpointTransport : undefined;
    const client = createClient(ConnectionService, createConnectTransport({ baseUrl: origin, endpointPublicKey, endpointTransport,
      transportKind: endpointTransport?.kind ?? "https", useBinaryFormat: true, isolateFailures: true }));
    const identity = parseNodeIdentity((await client.getServerInfo({}, options(signal))).server);
    if (identity.serverId !== ticket.serverId) throw new EndpointTrustError();
    signal?.throwIfAborted();
    await client.unregisterMobilePush({
      serverId: ticket.serverId,
      registrationId: ticket.registrationId,
      revocationSecret: ticket.secret
    }, options(signal));
  },
  async readSession(credential, sessionId, signal) {
    const response = await createClient(EventService, credentialTransport(credential)).getSnapshot({
      scope: { kind: { case: "session", value: { sessionId, recentTimelineItems: 120 } } }
    }, options(signal));
    if (!response.snapshot || !response.snapshot.sessions.some((session) => session.sessionId === sessionId)) {
      throw new Error("The selected task is no longer available on this Joko node.");
    }
    return response.snapshot;
  },
  async readNativeSessionTree(credential, sessionId, signal) {
    if (!sessionId) throw new Error("A current task is required for native branches.");
    const response = await createClient(SessionService, credentialTransport(credential))
      .getNativeSessionTree({ sessionId }, options(signal));
    if (!response.tree) throw new Error("The Joko node returned no native branch tree.");
    return response.tree;
  },
  async previewTaskTagDeletion(credential, taskTagId, signal) {
    if (!taskTagId) throw new Error("An exact task tag is required.");
    const response = await createClient(SessionService, credentialTransport(credential))
      .previewTaskTagDeletion({ taskTagId }, options(signal));
    if (!response.preview || response.preview.taskTagId !== taskTagId) {
      throw new Error("The Joko node returned a mismatched task-tag delete preview.");
    }
    return response.preview;
  },
  async readTaskHeaderRole(credential, sessionId, signal) {
    signal?.throwIfAborted();
    if (!sessionId) throw new Error("A current task is required for its header.");
    const response = await createClient(CollaborationService, credentialTransport(credential))
      .listCollaborationGoals({ sessionId, includeArchived: true }, { ...options(signal), timeoutMs: 12_000 });
    signal?.throwIfAborted();
    return mobileTaskHeaderRole(sessionId, response.access);
  },
  async suggestSessionTitle(credential, sessionId, signal) {
    signal?.throwIfAborted();
    if (!sessionId) throw new Error("A current task is required to suggest its title.");
    const response = await createClient(SessionService, credentialTransport(credential))
      .suggestSessionTitle({ sessionId }, options(signal));
    signal?.throwIfAborted();
    return response;
  },
  async listBackgroundTasks(credential, sessionId, pageToken = "", signal) {
    signal?.throwIfAborted();
    if (!sessionId) throw new Error("A current task is required for background activity.");
    const response = await createClient(SessionService, credentialTransport(credential))
      .listBackgroundTasks({ sessionId, page: { pageToken, pageSize: 100 } }, options(signal));
    if (response.backgroundTasks.some((task) => !task.backgroundTaskId || task.sessionId !== sessionId)) {
      throw new Error("The background activity response belongs to another task.");
    }
    return { tasks: response.backgroundTasks, nextPageToken: response.page?.nextPageToken ?? "" };
  },
  async readBackgroundTaskOutput(credential, sessionId, backgroundTaskId, signal) {
    const response = await createClient(SessionService, credentialTransport(credential))
      .getBackgroundTaskOutput({ sessionId, backgroundTaskId, maximumBytes: 16_384 }, options(signal));
    if (!response.output || response.output.sessionId !== sessionId || response.output.backgroundTaskId !== backgroundTaskId) throw new Error("The background output belongs to another task.");
    return response.output;
  },
  async listSubagentRuns(credential, sessionId, pageToken = "", signal) {
    signal?.throwIfAborted();
    if (!sessionId) throw new Error("A current task is required for delegated activity.");
    const response = await createClient(SubagentService, credentialTransport(credential))
      .listSubagentRuns({ sessionId, page: { pageToken, pageSize: 100 } }, options(signal));
    if (response.runs.some((run) => !run.subagentRunId || run.sessionId !== sessionId)) {
      throw new Error("The delegated activity response belongs to another task.");
    }
    return { runs: response.runs, nextPageToken: response.page?.nextPageToken ?? "" };
  },
  async getSubagentRun(credential, sessionId, runId, signal) {
    signal?.throwIfAborted();
    if (!sessionId || !runId) throw new Error("An exact delegated run is required.");
    const response = await createClient(SubagentService, credentialTransport(credential))
      .getSubagentRun({ sessionId, subagentRunId: runId }, options(signal));
    if (!response.run?.run || response.run.run.sessionId !== sessionId || response.run.run.subagentRunId !== runId) {
      throw new Error("The delegated detail response belongs to another run.");
    }
    return response.run;
  },
  async listSubagentTranscript(credential, sessionId, runId, childId = "", pageToken = "", signal) {
    signal?.throwIfAborted();
    if (!sessionId || !runId) throw new Error("An exact delegated run is required.");
    const response = await createClient(SubagentService, credentialTransport(credential))
      .listSubagentTranscript({ sessionId, subagentRunId: runId, childId, page: { pageToken, pageSize: 200 } }, options(signal));
    if (response.entries.some((entry) => !entry.entryId || entry.sequence < 0n)) throw new Error("The delegated transcript contains an invalid entry.");
    return { entries: response.entries, nextPageToken: response.page?.nextPageToken ?? "", tailPageToken: response.tailPageToken };
  },
  async discoverNativeSessions(credential, targetId, signal) {
    const client = createClient(SessionService, credentialTransport(credential));
    return collectNativeSessionPages(pageToken => client.discoverNativeSessions({
      targetId, page: { pageSize: 500, pageToken }
    }, { signal }), signal);
  },
  async readHistory(credential, sessionId, before, signal) {
    const response = await createClient(SessionService, credentialTransport(credential)).listSessionTimeline({
      sessionId, limit: 120, ...(before === undefined ? {} : { beforeCursor: before })
    }, options(signal));
    return { events: response.events, ...(response.nextBeforeCursor === undefined ? {} : { before: response.nextBeforeCursor }) };
  },
  async readAround(credential, sessionId, eventId, signal) {
    const response = await createClient(SessionService, credentialTransport(credential)).listSessionTimeline({
      sessionId, aroundEventId: eventId, limit: 120
    }, options(signal));
    return response.events;
  },
  async searchSessionMessages(credential, query, status, signal) {
    const parsed = parseConversationSearchQuery(query);
    if (parsed.explicit && parsed.terms.length === 0) {
      return {
        matches: [],
        poolCapped: false,
        vectorUsed: false,
        querySyntaxVersion: CONVERSATION_SEARCH_QUERY_SYNTAX_VERSION
      };
    }
    const client = createClient(SessionService, credentialTransport(credential));
    return collectSessionMessageSearchPages(async (pageToken) => {
      const response = await client.searchSessionMessages({
        scope: { case: "owner", value: {} },
        query,
        page: { pageSize: MESSAGE_SEARCH_PAGE_SIZE, pageToken },
        semanticMode: parsed.explicit
          ? SessionMessageSearchSemanticMode.KEYWORD
          : SessionMessageSearchSemanticMode.UNSPECIFIED,
        filters: { sessionStatus: status }
      }, options(signal));
      if (!response.page) throw new Error("The Joko node did not return message-search page metadata.");
      return {
        matches: response.matches,
        nextPageToken: response.page.nextPageToken,
        totalSize: response.page.totalSize,
        poolCapped: response.poolCapped,
        vectorUsed: response.vectorUsed,
        querySyntaxVersion: response.querySyntaxVersion
      };
    }, query);
  },
  async listWorkspaceDirectory(credential, workspaceId, parentPath, signal) {
    if (!workspaceId) throw new Error("A current Workspace is required.");
    const parent = canonicalWorkspacePath(parentPath, true);
    const client = createClient(WorkspaceService, credentialTransport(credential));
    return collectWorkspaceDirectoryPages(workspaceId, parent, async (pageToken) => {
      const response = await client.listWorkspaceEntries({
        workspaceId,
        parentRelativePath: parent,
        includeHidden: true,
        listingPolicy: WorkspaceEntryListingPolicy.DOCUMENT_TREE,
        page: { pageSize: WORKSPACE_PAGE_SIZE, pageToken }
      }, options(signal));
      if (!response.page) throw new Error("The Joko node did not return workspace-directory page metadata.");
      return {
        entries: response.entries,
        nextPageToken: response.page.nextPageToken,
        totalSize: response.page.totalSize,
        revision: responseRevision(response.revision)
      };
    });
  },
  async listWorkspaceChangeSets(credential, workspaceId, sessionId, signal) {
    signal?.throwIfAborted();
    if (!workspaceId || !sessionId) throw new Error("A current Workspace and task are required.");
    const client = createClient(WorkspaceService, credentialTransport(credential));
    return collectWorkspaceChangeSetPages(workspaceId, sessionId, async (pageToken) => {
      signal?.throwIfAborted();
      const response = await client.listWorkspaceChangeSets({ workspaceId, sessionId,
        page: { pageSize: WORKSPACE_PAGE_SIZE, pageToken } }, options(signal));
      if (!response.page) throw new Error("The Joko node did not return Workspace checkpoint page metadata.");
      return { changeSets: response.changeSets, nextPageToken: response.page.nextPageToken, totalSize: response.page.totalSize };
    });
  },
  async previewWorkspaceRewind(credential, workspaceId, changeSetId, signal, messageHistory) {
    signal?.throwIfAborted();
    if (!workspaceId || !changeSetId) throw new Error("A current Workspace checkpoint is required.");
    const response = await createClient(WorkspaceService, credentialTransport(credential))
      .previewWorkspaceRewind({ workspaceId, changeSetId, messageHistory }, options(signal));
    if (!response.preview) throw new Error("The Joko node did not return a Workspace rewind preview.");
    return messageHistory && response.historyPreview
      ? { ...response.preview, historyPreview: response.historyPreview } : response.preview;
  },
  async listWorkspaceFileIndex(credential, workspaceId, signal) {
    if (!workspaceId) throw new Error("A current Workspace is required.");
    const response = await createClient(WorkspaceService, credentialTransport(credential))
      .listWorkspaceFiles({ workspaceId }, options(signal));
    if (response.relativePaths.length > 30_000) throw new Error("The Joko node returned an oversized workspace file index.");
    const paths = response.relativePaths.map((path) => canonicalWorkspacePath(path));
    if (new Set(paths).size !== paths.length) throw new Error("The Joko node returned duplicate workspace file-index paths.");
    return { paths, truncated: response.truncated, revision: responseRevision(response.revision) };
  },
  async searchWorkspace(credential, workspaceId, query, caseSensitive, signal) {
    if (!workspaceId || !query) throw new Error("A current Workspace and literal search query are required.");
    const client = createClient(WorkspaceService, credentialTransport(credential));
    return collectWorkspaceSearchPages(workspaceId, async (pageToken) => {
      const response = await client.searchWorkspace({
        workspaceId,
        query,
        relativePathPrefix: "",
        caseSensitive,
        regularExpression: false,
        includeEntryRevisions: true,
        page: { pageSize: WORKSPACE_PAGE_SIZE, pageToken }
      }, options(signal));
      if (!response.page) throw new Error("The Joko node did not return workspace-search page metadata.");
      return {
        matches: response.matches,
        nextPageToken: response.page.nextPageToken,
        totalSize: response.page.totalSize,
        revision: responseRevision(response.revision),
        truncated: response.truncated,
        totalFiles: response.totalFiles
      };
    });
  },
  async *watchWorkspace(credential, workspaceId, signal) {
    if (!workspaceId) throw new Error("A current Workspace is required.");
    const client = createClient(WorkspaceService, credentialTransport(credential));
    let previousSequence = 0n;
    for await (const response of client.watchWorkspaceFileChanges({
      scope: { kind: { case: "workspace", value: { workspaceId } } }
    }, { signal })) {
      const change = response.change;
      if (!change || change.workspaceId !== workspaceId || change.sequence <= previousSequence || !change.streamRevision) {
        throw new Error("The Joko node returned an invalid workspace change stream.");
      }
      if (change.kind !== WorkspaceFileChangeKind.OVERFLOW && change.kind !== WorkspaceFileChangeKind.RESYNC) {
        canonicalWorkspacePath(change.relativePath);
      }
      if (change.kind === WorkspaceFileChangeKind.RENAMED) canonicalWorkspacePath(change.previousRelativePath);
      previousSequence = change.sequence;
      yield change;
    }
  },
  async readWorkspaceFile(credential, workspaceId, relativePath, revision, signal) {
    const path = canonicalWorkspacePath(relativePath);
    if (!workspaceId || !revision.opaqueRevision) throw new Error("A current Workspace file revision is required.");
    // Paged text is fetched and verified in full through the original Blob.
    // Avoid sending another 2 MiB over the paired link just to check the prefix.
    const inlineWindow = 2_097_152n;
    const paged = revision.byteSize > inlineWindow && revision.byteSize <= BigInt(MOBILE_BLOB_PREVIEW_MAXIMUM_BYTES);
    const response = await createClient(WorkspaceService, credentialTransport(credential)).readWorkspaceFile({
      workspaceId,
      relativePath: path,
      startByte: 0n,
      maximumBytes: paged ? 65_536n : inlineWindow,
      expectedRevision: revision
    }, options(signal));
    return assertWorkspaceFilePreview(workspaceId, path, revision, response.preview);
  },
  async materializeWorkspaceFileBlob(credential, workspaceId, relativePath, revision, signal) {
    const path = canonicalWorkspacePath(relativePath);
    if (!workspaceId || !revision.opaqueRevision) throw new Error("A current Workspace file revision is required.");
    if (revision.byteSize < 0n || revision.byteSize > BigInt(MOBILE_FILE_SHARE_MAXIMUM_BYTES)) {
      throw new Error("The Workspace file exceeds the mobile sharing limit.");
    }
    const response = await createClient(WorkspaceService, credentialTransport(credential)).readWorkspaceFile({
      workspaceId,
      relativePath: path,
      startByte: 0n,
      maximumBytes: BigInt(MOBILE_FILE_SHARE_MAXIMUM_BYTES),
      expectedRevision: revision,
      requireBlob: true
    }, options(signal));
    return assertMaterializedWorkspaceBlob(workspaceId, path, revision, response.preview);
  },
  async readWorkspaceHtmlSnapshot(credential, sessionId, file, signal, source) {
    const relativePath = canonicalWorkspacePath(file.relativePath);
    const revision = source ? /^workspace-html-source:[0-9a-f]{64}$/u : /^workspace-html:[0-9a-f]{64}$/u;
    if (!sessionId || !file.workspaceId || file.expectedRevision !== "" && !revision.test(file.expectedRevision)
      || source && (source.sessionGeneration < 1n || source.byteSize < 0n)) {
      throw new Error("A current task and canonical HTML snapshot reference are required.");
    }
    const response = await createClient(WorkspaceService, credentialTransport(credential))
      .readWorkspaceHtmlSnapshot({ sessionId, file: { ...file, relativePath }, sourceSessionGeneration: source?.sessionGeneration }, options(signal));
    signal?.throwIfAborted();
    if (!response.file || response.file.workspaceId !== file.workspaceId || response.file.relativePath !== relativePath
      || !revision.test(response.file.expectedRevision)
      || response.sourceByteSize !== source?.byteSize || source && response.utf8Html !== ""
      || file.expectedRevision !== "" && response.file.expectedRevision !== file.expectedRevision
      || new TextEncoder().encode(response.utf8Html).byteLength > 2_097_152) {
      throw new Error("The Joko node returned a mismatched complete HTML snapshot.");
    }
    return { file: response.file, html: response.utf8Html };
  },
  async listSessionArtifacts(credential, sessionId, signal) {
    if (!sessionId) throw new Error("A current task is required for Generated files.");
    const client = createClient(ArtifactService, credentialTransport(credential));
    return collectArtifactPages(sessionId, async (pageToken) => {
      const response = await client.listArtifacts({
        sessionId,
        page: { pageSize: WORKSPACE_PAGE_SIZE, pageToken }
      }, options(signal));
      if (!response.page) throw new Error("The Joko node did not return Artifact page metadata.");
      return {
        artifacts: response.artifacts,
        nextPageToken: response.page.nextPageToken,
        totalSize: response.page.totalSize,
        revision: responseRevision(response.revision)
      };
    });
  },
  async getSessionRuntimeControl(credential, sessionId, signal) {
    const result = await createClient(SessionService, credentialTransport(credential))
      .getSessionRuntimeControl({ sessionId }, options(signal));
    if (!result.control) throw new Error("The task runtime selection is unavailable.");
    return result.control;
  },
  readHistoryForkSource: (credential, location, signal) => readHistoryForkSource(credentialTransport(credential), location, signal),
  async readRuntimeHandoff(credential, sessionId, eventId, signal) {
    const result = await createClient(SessionService, credentialTransport(credential))
      .getSessionRuntimeControl({ sessionId, handoffEventId: eventId }, options(signal));
    return result.handoff;
  },
  async getPhoneDiagnosticRequest(credential, sessionId, sessionGeneration, signal) {
    const result = await createClient(PhoneDiagnosticsService, credentialTransport(credential))
      .getPhoneDiagnosticRequest({ sessionId, sessionGeneration }, options(signal));
    return result.request;
  },
  async resolvePhoneDiagnosticRequest(credential, request, signal) {
    return createClient(PhoneDiagnosticsService, credentialTransport(credential)).resolvePhoneDiagnosticRequest(request, options(signal));
  },
  async listRuntimeCommands(credential, sessionId, signal) {
    if (!validCatalogIdentity(sessionId, 1_024)) throw new Error("A current task is required for its runtime command catalog.");
    const response = await createClient(SessionService, credentialTransport(credential))
      .listRuntimeCommands({ sessionId }, options(signal));
    return response.commands;
  },
  async listSessionResources(credential, sessionId, signal) {
    if (!validCatalogIdentity(sessionId, 1_024)) throw new Error("A current task is required for its Resource catalog.");
    const response = await createClient(SessionService, credentialTransport(credential))
      .listSessionResources({ sessionId }, options(signal));
    return assertSessionResourceCatalog(sessionId, response.resources);
  },
  async listArtifactReferenceCatalog(credential, sessionId, generation, signal) {
    if (!validCatalogIdentity(sessionId, 1_024) || generation < 1n || generation > 0xffff_ffff_ffff_ffffn) {
      throw new Error("A current task generation is required for its Artifact reference catalog.");
    }
    const client = createClient(ArtifactService, credentialTransport(credential));
    return collectArtifactReferencePages(async (pageToken) => {
      const response = await client.listArtifacts({
        referenceTargetSessionId: sessionId,
        referenceTargetGeneration: generation,
        page: { pageSize: WORKSPACE_PAGE_SIZE, pageToken }
      }, options(signal));
      if (!response.page) throw new Error("The Joko node did not return Artifact reference page metadata.");
      return {
        artifacts: response.artifacts,
        nextPageToken: response.page.nextPageToken,
        totalSize: response.page.totalSize,
        revision: responseRevision(response.revision)
      };
    });
  },
  async listSchedules(credential, signal, pending) {
    const client = createClient(SchedulerService, credentialTransport(credential));
    return collectSchedulePages(async (pageToken) => {
      const response = await client.listSchedules({
        page: { pageSize: SCHEDULE_PAGE_SIZE, pageToken }
      }, options(signal));
      if (!response.page) throw new Error("The Joko node did not return Automation catalog page metadata.");
      if (!pageToken) pending?.(response.pendingProjectAutomationTargetIds);
      return {
        schedules: response.schedules,
        nextPageToken: response.page.nextPageToken,
        totalSize: response.page.totalSize
      };
    });
  },
  async reviewProjectAutomations(credential, targetId, signal) {
    if (!validCatalogIdentity(targetId, 512)) throw new Error("A current project is required.");
    const response = await createClient(SchedulerService, credentialTransport(credential)).listSchedules({
      targetId, includeProjectAutomationReview: true, page: { pageSize: 1 }
    }, options(signal));
    return projectAutomationPreview(response.projectAutomationReview, targetId, credential);
  },
  async readSchedule(credential, scheduleId, signal) {
    if (!validCatalogIdentity(scheduleId, 512)) throw new Error("A current Automation Schedule is required.");
    const response = await createClient(SchedulerService, credentialTransport(credential))
      .getSchedule({ scheduleId }, options(signal));
    if (!response.schedule || response.schedule.scheduleId !== scheduleId) {
      throw new Error("The Joko node returned a different Automation Schedule.");
    }
    return response.schedule;
  },
  async listScheduleHistory(credential, scheduleId, pageToken = "", signal) {
    if (!validCatalogIdentity(scheduleId, 512) || !validSchedulePageToken(pageToken)) {
      throw new Error("A current Automation Schedule and valid history cursor are required.");
    }
    const response = await createClient(SchedulerService, credentialTransport(credential))
      .listScheduleRunHistory({
        scheduleId,
        page: { pageSize: SCHEDULE_HISTORY_PAGE_SIZE, pageToken }
      }, options(signal));
    if (!response.page) throw new Error("The Joko node did not return Automation history page metadata.");
    return validateScheduleHistoryPage(scheduleId, pageToken, {
      history: response.history,
      nextPageToken: response.page.nextPageToken,
      totalSize: response.page.totalSize
    });
  },
  async readSchedulerRuntime(credential, signal) {
    const response = await createClient(SchedulerService, credentialTransport(credential))
      .getSchedulerRuntime({}, options(signal));
    if (!response.runtime) throw new Error("The Joko node returned no Scheduler runtime.");
    return response.runtime;
  },
  async readSessionArchivePreview(credential, sessionId, signal) {
    const response = await createClient(WorktreeService, credentialTransport(credential))
      .getSessionWorktreeRemovalPreview({ sessionId }, options(signal));
    if (response.sessionId !== sessionId) throw new Error("The archive preview belongs to another task.");
    return readSessionArchivePreview(response);
  },
  async probeTargetWorktree(credential, targetId, signal, includeSparseProfiles = false) {
    if (!validCatalogIdentity(targetId, 512)) throw new Error("A current Target is required for Worktree discovery.");
    const response = await createClient(WorktreeService, credentialTransport(credential))
      .probeTargetWorktree({ targetId, includeSparseProfiles }, options(signal));
    if (response.targetId !== targetId) throw new Error("The Joko node returned a Worktree probe for another Target.");
    return {
      targetId,
      eligibility: mobileWorktreeEligibility(response.eligibility),
      ...(includeSparseProfiles && response.eligibility === WorktreeEligibility.ELIGIBLE && { repositoryRoot: response.repositoryRootDisplay }),
      ...(response.sourcePreference && { sourcePreference: readWorktreeSourcePreference(targetId, response.sourcePreference) }),
      ...(response.checkoutDefault && { checkoutDefault: readCheckoutDefault(targetId, response.sourcePreference?.projectBinding, response.checkoutDefault) }),
      ...(response.onDemandAvailable && { onDemandAvailable: true }),
      ...(includeSparseProfiles && response.sparseProfiles && { sparseProfiles: mapSparseProfiles(response.sparseProfiles) }),
      canRefreshRemote: response.canRefreshRemote
    };
  },
  async *watchTargetWorktreeSourcePreference(credential, targetId, initial, signal) {
    for await (const update of watchWorktreePreferences(credentialTransport(credential), targetId, initial, signal)) {
      if (update.sourcePreference) yield update.sourcePreference;
    }
  },
  setTargetWorktreeSourcePreference: (credential, targetId, expectedRevision, sourceRef, signal) =>
    writeWorktreeSourcePreference(credentialTransport(credential), targetId, expectedRevision, sourceRef, signal),
  projectCheckout: (credential, input) => projectCheckout({ ...input, transport: credentialTransport(credential) }),
  worktreeBranchRpc(credential, targetId) {
    const service = createClient(WorktreeService, credentialTransport(credential));
    return {
      status: async (sourceRef, signal) => (await service.getTargetWorktreeBranchStatus({ targetId, sourceRef }, options(signal))).status,
      sync: async (sourceRef, expectedRevision, operationId, signal) => (await service.syncTargetWorktreeBranch({
        targetId, sourceRef, expectedRevision, operationId
      }, options(signal))).operation,
      operation: async (operationId, signal) => (await service.getWorktreeBranchSyncOperation({ operationId }, options(signal))).operation
    };
  },
  async listTargetWorktreeSources(credential, targetId, signal) {
    if (!validCatalogIdentity(targetId, 512)) throw new Error("A current Target is required for Worktree discovery.");
    const client = createClient(WorktreeService, credentialTransport(credential));
    return collectTargetWorktreeSourcePages(async (pageToken) => {
      const response = await client.listTargetWorktreeSources({
        targetId,
        page: { pageSize: WORKSPACE_PAGE_SIZE, pageToken }
      }, options(signal));
      if (!response.page) throw new Error("The Joko node did not return Worktree source page metadata.");
      return {
        sources: response.sources.map((source) => ({
          ref: source.ref,
          commit: source.commit,
          displayName: source.displayName,
          remote: source.remote,
          current: source.current
        })),
        nextPageToken: response.page.nextPageToken,
        totalSize: response.page.totalSize
      };
    });
  },
  async downloadBlob(credential, blob, signal) {
    assertDownloadBlob(blob);
    const current = mobileMediaByteCache.captureOwner(credential.profileId, () => signal?.throwIfAborted());
    current();
    const response = await createClient(ArtifactService, credentialTransport(credential))
      .getBlobDownloadTicket({ blobId: blob.blobId }, options(signal));
    current();
    authorizeVerifiedBlobDownload(credential, blob, response.ticket);
    const cached = await mobileMediaByteCache.get(credential, blob, current).catch(() => undefined);
    current(); if (cached) return cached;
    const result = await downloadVerifiedBlob(credential, blob, response.ticket, signal);
    current();
    await mobileMediaByteCache.put(credential, blob, result.bytes, current).catch(() => undefined);
    current(); return result;
  },
  async readCachedBlob(credential, blob, signal) {
    const result = await mobileMediaByteCache.get(credential, blob, () => signal?.throwIfAborted()).catch(() => undefined);
    signal?.throwIfAborted(); return result;
  },
  async readCachedImageThumbnail(credential, blob, edge, signal) {
    const result = await mobileMediaByteCache.getThumbnail(credential, blob, edge, () => signal?.throwIfAborted()).catch(() => undefined);
    signal?.throwIfAborted(); return result;
  },
  clearMediaCache: (profileId) => mobileMediaByteCache.clear(profileId),
  async readImageThumbnail(credential, blob, edge, signal) {
    assertDownloadBlob(blob);
    const current = mobileMediaByteCache.captureOwner(credential.profileId, () => signal?.throwIfAborted());
    const client = createClient(ArtifactService, credentialTransport(credential));
    const cached = await mobileMediaByteCache.getThumbnail(credential, blob, edge, current).catch(() => undefined);
    current();
    if (cached) {
      const authorization = await client.getBlobDownloadTicket({ blobId: blob.blobId }, options(signal));
      current(); authorizeVerifiedBlobDownload(credential, blob, authorization.ticket); return cached;
    }
    const response = await client
      .getImageThumbnail({ expectedSourceBlob: blob, maximumEdgePixels: edge }, options(signal));
    signal?.throwIfAborted(); const source = response.sourceBlob;
    if (!source || source.blobId !== blob.blobId || source.sha256Hex !== blob.sha256Hex || source.byteSize !== blob.byteSize
      || source.mediaType !== blob.mediaType || source.fileName !== blob.fileName) throw new Error("The thumbnail belongs to another canonical Blob.");
    if (response.result.case === "unavailable") {
      if (![ImageThumbnailUnavailableReason.UNSUPPORTED, ImageThumbnailUnavailableReason.INPUT_TOO_LARGE,
        ImageThumbnailUnavailableReason.RENDER_FAILED, ImageThumbnailUnavailableReason.BUSY].includes(response.result.value)) throw new Error("The image thumbnail outcome is unknown.");
      return undefined;
    }
    if (response.result.case !== "thumbnail") throw new Error("The image thumbnail result is missing.");
    const value = response.result.value;
    if (value.mediaType !== "image/webp" || !/^[0-9a-f]{64}$/u.test(value.sha256Hex) || !value.data.length || value.data.length > 700 * 1024
      || !Number.isSafeInteger(value.widthPixels) || !Number.isSafeInteger(value.heightPixels) || value.widthPixels < 1 || value.heightPixels < 1
      || value.widthPixels > edge || value.heightPixels > edge || value.sourceWidthPixels < 1 || value.sourceHeightPixels < 1
      || value.sourceWidthPixels > 16_384 || value.sourceHeightPixels > 16_384 || value.sourceWidthPixels * value.sourceHeightPixels > 64 * 1024 * 1024
      || Math.max(value.widthPixels, value.heightPixels) > Math.max(value.sourceWidthPixels, value.sourceHeightPixels)) throw new Error("The image thumbnail exceeds its presentation bounds.");
    await mobileMediaByteCache.putThumbnail(credential, blob, edge, value, current).catch(() => undefined);
    current(); return value;
  },
  async authorizeBlobDownload(credential, blob, signal) {
    assertShareBlob(blob);
    const response = await createClient(ArtifactService, credentialTransport(credential))
      .getBlobDownloadTicket({ blobId: blob.blobId }, options(signal));
    signal?.throwIfAborted();
    return authorizeVerifiedBlobDownload(credential, blob, response.ticket);
  },
  async uploadBlob(credential, source, signal) {
    const exact = assertBlobUploadSource(source);
    const current = mobileMediaByteCache.captureOwner(credential.profileId, () => signal?.throwIfAborted());
    const client = createClient(ArtifactService, credentialTransport(credential));
    const response = await client.beginBlobUpload({
      fileName: exact.fileName,
      mediaType: exact.mediaType,
      byteSize: BigInt(exact.byteSize),
      sha256Hex: exact.sha256Hex,
      disposition: BlobDisposition.ATTACHMENT
    }, options(signal));
    const result = await uploadVerifiedBlob(
      credential,
      exact,
      response.upload,
      async (uploadId, completeSignal) => (await client.completeBlobUpload(
        { uploadId },
        options(completeSignal)
      )).blob,
      signal
    );
    if (exact.mediaType.startsWith("image/") && exact.byteSize <= 32 * 1024 * 1024) {
      await (async () => {
        current(); const { File } = await import("expo-file-system"); const file = new File(exact.uri);
        if (!file.exists || file.size !== exact.byteSize) return;
        const bytes = await file.bytes(); current(); await mobileMediaByteCache.put(credential, result, bytes, current);
      })().catch(() => undefined);
    }
    signal?.throwIfAborted(); return result;
  },
  async getVoiceInputCapabilities(credential, signal) {
    const response = await createClient(VoiceInputService, credentialTransport(credential))
      .getVoiceInputCapabilities({}, options(signal));
    return projectMobileVoiceCapability(response.profile);
  },
  async getVoiceInputServiceSettings(credential, signal) {
    const response = await createClient(SettingsService, credentialTransport(credential)).getSettings({}, options(signal));
    signal?.throwIfAborted();
    return assertMobileVoiceServiceSettings(response.settings?.voiceInput);
  },
  async uploadVoiceInputSecret(credential, secret, fallback, signal) {
    signal?.throwIfAborted();
    const bytes = new TextEncoder().encode(secret);
    try {
      if (bytes.length === 0 || bytes.length > 64 * 1024) throw new Error("The voice credential input is invalid.");
      const response = await createClient(CredentialService, credentialTransport(credential))
        .beginCredentialUpload({ kind: CredentialKind.API_KEY, providerId: "" }, options(signal));
      signal?.throwIfAborted();
      const ticket = response.ticket;
      if (!ticket?.ticketId || ticket.maximumBytes < BigInt(bytes.length) || !ticket.relativeEndpoint.startsWith("/")) throw new Error("The voice credential channel is unavailable.");
      const endpoint = new URL(ticket.relativeEndpoint, credential.origin);
      if (endpoint.origin !== new URL(credential.origin).origin || endpoint.username || endpoint.password || endpoint.hash) throw new Error("The voice credential channel is invalid.");
      const upload = await createConnectionFetch(credential)(endpoint.toString(), { method: "PUT", headers: {
        authorization: `Bearer ${credential.authKey}`, "content-type": "application/octet-stream"
      }, body: bytes, signal });
      signal?.throwIfAborted();
      if (!upload.ok) throw new Error("The voice credential could not be uploaded.");
      return ticket.ticketId;
    } finally { bytes.fill(0); }
  },
  async testVoiceInputConnection(credential, signal) {
    const result = await createClient(VoiceInputService, credentialTransport(credential)).testVoiceInputConnection({}, options(signal));
    signal?.throwIfAborted();
    return result;
  },
  async getVoiceInputDictionary(credential, signal) {
    const response = await createClient(VoiceInputService, credentialTransport(credential))
      .getVoiceInputDictionary({}, options(signal));
    return projectMobileVoiceDictionarySnapshot(response.dictionary);
  },
  async getVoiceInputDictionaryReadOnly(credential, signal) {
    const response = await createClient(VoiceInputService, credentialTransport(credential))
      .getVoiceInputDictionaryReadOnly({}, options(signal));
    return projectVoiceDictionaryReadOnly(response.dictionary);
  },
  async *watchVoiceInputDictionaryReadOnly(credential, signal) {
    let sequence = 0n;
    const request = new AbortController();
    const cancel = (): void => request.abort();
    if (signal.aborted) cancel(); else signal.addEventListener("abort", cancel, { once: true });
    try {
      const stream = createClient(VoiceInputService, credentialTransport(credential)).watchVoiceInputDictionaryReadOnly({}, options(request.signal));
      for await (const response of stream) {
        request.signal.throwIfAborted();
        sequence = nextVoiceDictionaryWatchSequence(response.sequence, sequence);
        yield projectVoiceDictionaryReadOnly(response.dictionary);
      }
    } finally { cancel(); signal.removeEventListener("abort", cancel); }
  },
  async applyVoiceInputDictionaryLearning(credential, expectedRevision, actions, signal) {
    const response = await createClient(VoiceInputService, credentialTransport(credential))
      .applyVoiceInputDictionaryLearning({ expectedRevision, actions: mobileVoiceDictionaryLearningRequest(actions) }, options(signal));
    return projectMobileVoiceDictionarySnapshot(response.dictionary);
  },
  async adviseVoiceInputDictionaryEdit(credential, draft, signal) {
    const response = await createClient(VoiceInputService, credentialTransport(credential))
      .adviseVoiceInputDictionaryEdit(mobileVoiceDictionaryAdviceRequest(draft), options(signal));
    return Object.freeze({ actions: projectMobileVoiceDictionaryAdvice(response.actions, draft) });
  },
  async startVoiceInput(credential, requestId, mimeType, locale, refinement, signal, recognitionContext) {
    const response = await createClient(VoiceInputService, credentialTransport(credential))
      .startVoiceInput(mobileVoiceStartRequest(requestId, mimeType, locale, refinement, recognitionContext), options(signal));
    return projectMobileVoiceSession(response.session);
  },
  async appendVoiceAudio(credential, voiceInputId, chunkSequence, audio, durationMs, voiced, signal) {
    const response = await createClient(VoiceInputService, credentialTransport(credential))
      .appendVoiceAudio({ voiceInputId, chunkSequence, audio: Uint8Array.from(audio), durationMs, voiced }, options(signal));
    return projectMobileVoiceSession(response.session);
  },
  async stopVoiceInput(credential, voiceInputId, expectedNextChunkSequence, signal) {
    const response = await createClient(VoiceInputService, credentialTransport(credential))
      .stopVoiceInput({ voiceInputId, expectedNextChunkSequence }, options(signal));
    return projectMobileVoiceSession(response.session);
  },
  async cancelVoiceInput(credential, voiceInputId, signal) {
    const response = await createClient(VoiceInputService, credentialTransport(credential))
      .cancelVoiceInput({ voiceInputId }, options(signal));
    return projectMobileVoiceSession(response.session);
  },
  async getVoiceInputSession(credential, voiceInputId, signal) {
    const response = await createClient(VoiceInputService, credentialTransport(credential))
      .getVoiceInputSession({ voiceInputId }, options(signal));
    return projectMobileVoiceSession(response.session);
  },
  async *streamOwner(credential, after, signal, onReady) {
    let ready = false;
    for await (const response of streamLiveEvents(credentialTransport(credential), { kind: { case: "owner", value: {} } }, after, signal)) {
      if (response.event) yield response.event;
      else if (!ready) { ready = true; onReady?.(); }
    }
  },
  pairedDraft(credential, id, generation, signal) {
    return pairedDraftPort(credentialTransport(credential), id, generation, signal);
  },
  newComposerDraft(credential, signal) {
    return newComposerDraftPort(credentialTransport(credential), credential.serverId, signal);
  },
  watchPairedDraftPresence(credential, onChange, signal) {
    return watchPairedDraftPresence(credentialTransport(credential), { onChange, signal, mode: "poll" });
  },
  externalSessionImport(credential, signal) {
    return createExternalSessionImportClient(credentialTransport(credential), signal, async () => (await import("expo-crypto")).randomUUID());
  },
  taskArchive(credential, signal, current) {
    return taskArchivePort(credentialTransport(credential), signal, current);
  },
  streamTaskActivity(credential, viewedSessionIds, signal, protection) {
    return streamTaskActivity(credentialTransport(credential), viewedSessionIds, signal, protection);
  },
  projectCreation(credential, lifetime) {
    return createProjectCreationClient(credentialTransport(credential), credential.connectionId, lifetime);
  },
  async projectArtwork(credential, targetId, revision, online, signal) {
    const request = { targetId, expectedRevision: { value: revision }, includePublicSources: online };
    const response = await createClient(TargetService, credentialTransport(credential)).getProjectArtwork(request, options(signal));
    signal.throwIfAborted();
    return readProjectArtwork(targetId, revision, online, response);
  },
  async projectDirectoryReview(credential, targetId, revision, signal) {
    const response = await createClient(TargetService, credentialTransport(credential))
      .getProjectDirectoryReview({ targetId, expectedRevision: { value: revision } }, options(signal));
    signal.throwIfAborted();
    return readMobileProjectReview(targetId, revision, response);
  },
  async listProjectDirectories(credential, path, signal) {
    const result = await createClient(TargetService, credentialTransport(credential)).listProjectDirectories({ path }, options(signal));
    signal.throwIfAborted();
    return readMobileDirectoryPage(result);
  },
  async listReviewedSshProjectDirectories(credential, targetId, revision, review, path, signal) {
    const result = await createClient(TargetService, credentialTransport(credential)).listReviewedSshProjectDirectories({
      targetId, expectedRevision: { value: revision }, reviewKey: review.reviewKey, path
    }, options(signal));
    signal.throwIfAborted();
    return readReviewedSshDirectoryPage(review, result);
  },
  async prepareTarget(credential, target, signal) {
    const revision = target.version?.revision;
    if (!target.targetId || !revision || revision.value < 1n) throw new Error("A current target revision is required.");
    const response = await createClient(TargetService, credentialTransport(credential)).prepareTargetWorkspace({
      targetId: target.targetId, expectedTargetRevision: revision
    }, options(signal));
    if (!response.workspace || response.workspace.targetId !== target.targetId
      || response.workspace.version?.revision?.value !== revision.value || !response.workspace.workspaceId) {
      throw new Error("The prepared workspace did not match the selected target revision.");
    }
  },
  async submit(credential, operationId, mutation, signal) {
    const response = await createClient(OperationService, credentialTransport(credential)).submitOperation({
      operationId, connectionId: credential.connectionId, mutation
    }, options(signal));
    if (!response.operation) throw new Error("The Joko node did not return an operation receipt.");
    if (response.operation.operationId !== operationId || response.operation.connectionId !== credential.connectionId) {
      throw new Error("The Joko node returned a mismatched operation receipt.");
    }
    return response.operation;
  },
  async cancelSessionCreation(credential, operationId, mutation, signal) {
    const response = await createClient(OperationService, credentialTransport(credential)).cancelSessionCreation({
      original: { operationId, connectionId: credential.connectionId, mutation }
    }, options(signal));
    if (!response.operation || response.operation.operationId !== operationId || response.operation.connectionId !== credential.connectionId) {
      throw new Error("The Joko node returned a mismatched creation receipt.");
    }
    return response.operation;
  },
  async waitOperation(credential, operationId, signal) {
    const client = createClient(OperationService, credentialTransport(credential));
    let revision = 0n;
    for await (const response of client.watchOperation({ operationId }, options(signal))) {
      const operation = response.operation;
      if (!operation || operation.operationId !== operationId || operation.connectionId !== credential.connectionId) {
        throw new Error("The Joko node returned a mismatched operation update.");
      }
      const nextRevision = operation.version?.revision?.value ?? 0n;
      if (nextRevision > 0n && nextRevision < revision) {
        throw new Error("The Joko node returned a regressed operation update.");
      }
      revision = nextRevision > revision ? nextRevision : revision;
      if ([OperationState.SUCCEEDED, OperationState.FAILED, OperationState.CANCELLED, OperationState.CONFLICT].includes(operation.state)) {
        return operation;
      }
    }
    throw new Error("The Joko operation stream closed before a durable result.");
  },
  async getOperation(credential, operationId, signal) {
    let response;
    try {
      response = await createClient(OperationService, credentialTransport(credential)).getOperation({ operationId }, options(signal));
    } catch (error) {
      if (error instanceof ConnectError && error.code === Code.NotFound) return undefined;
      throw error;
    }
    if (!response.operation || response.operation.operationId !== operationId || response.operation.connectionId !== credential.connectionId) {
      throw new Error("The Joko node returned a mismatched operation identity.");
    }
    return response.operation;
  }
};

function mobileVoiceDictionaryAdviceRequest(draft: MobileVoiceDictionaryAdviceDraft) {
  if (draft.beforeText.length > MAXIMUM_MOBILE_VOICE_ADVICE_TEXT_CHARACTERS
    || draft.afterText.length > MAXIMUM_MOBILE_VOICE_ADVICE_TEXT_CHARACTERS
    || (draft.rawTranscriptText?.length ?? 0) > MAXIMUM_MOBILE_VOICE_ADVICE_TEXT_CHARACTERS) {
    throw new Error("The voice dictionary correction evidence exceeds the ephemeral request limit.");
  }
  return {
    beforeText: draft.beforeText,
    afterText: draft.afterText,
    ...(draft.rawTranscriptText === undefined ? {} : { rawTranscriptText: draft.rawTranscriptText }),
    ...(draft.locale === undefined ? {} : { locale: draft.locale }),
    existingEntries: draft.existingEntries.map((entry) => ({
      term: entry.term,
      source: entry.source === "automatic"
        ? VoiceInputDictionaryEntrySource.AUTOMATIC : VoiceInputDictionaryEntrySource.MANUAL,
      frequency: entry.frequency,
      aliases: entry.aliases.map((alias) => ({ text: alias.text, count: alias.count }))
    })),
    existingCandidates: draft.existingCandidates.map((candidate) => ({
      term: candidate.term,
      evidenceCount: candidate.evidenceCount,
      aliases: candidate.aliases.map((alias) => ({ text: alias.text, count: alias.count }))
    }))
  };
}

interface MobileVoiceDictionaryWireAction {
  readonly action: VoiceInputDictionaryLearningActionType;
  readonly term: string;
  readonly aliases: readonly string[];
  readonly termType: VoiceInputDictionaryTermType;
  readonly confidence: VoiceInputDictionaryLearningConfidence;
}

function projectMobileVoiceDictionaryAdvice(
  values: readonly MobileVoiceDictionaryWireAction[],
  draft: MobileVoiceDictionaryAdviceDraft
): readonly MobileVoiceDictionaryLearningAction[] {
  if (values.length > 3) throw new Error("The Joko node returned too many voice dictionary actions.");
  const actions = values.map(projectMobileVoiceDictionaryAction);
  const beforeEvidence = learningEvidenceKey(`${draft.beforeText}\n${draft.rawTranscriptText ?? ""}`);
  const afterEvidence = learningEvidenceKey(draft.afterText);
  if (actions.some((action) => !afterEvidence.includes(learningEvidenceKey(action.term))
    || action.aliases.some((alias) => !beforeEvidence.includes(learningEvidenceKey(alias))))) {
    throw new Error("The Joko node returned ungrounded voice dictionary evidence.");
  }
  return Object.freeze(actions);
}

function mobileVoiceStartRequest(
  requestId: string,
  mimeType: string,
  locale: string | undefined,
  refinement: MobileVoiceRefinementContext | undefined,
  recognitionContext?: MobileVoiceRecognitionContext
) {
  return {
    requestId,
    mimeType,
    ...(locale === undefined ? {} : { locale }),
    ...(refinement?.instructions === undefined ? {} : { refinementInstructions: refinement.instructions }),
    ...(refinement?.retryOfVoiceInputId === undefined ? {} : { retryOfVoiceInputId: refinement.retryOfVoiceInputId }),
    ...(recognitionContext === undefined ? {} : { recognitionContext: {
      contextData: normalizeMobileVoiceRecognitionContext(recognitionContext).contextData.map((item) => ({ text: item.text }))
    } })
  };
}

function projectMobileVoiceDictionaryAction(value: MobileVoiceDictionaryWireAction): MobileVoiceDictionaryLearningAction {
  const term = value.term.replace(/\s+/gu, " ").trim();
  if (!term || term.length > 120 || /[\u0000-\u001f\u007f]/u.test(term)) {
    throw new Error("The Joko node returned an invalid voice dictionary term.");
  }
  const aliases = value.aliases.map((alias) => alias.replace(/\s+/gu, " ").trim());
  const aliasKeys = aliases.map((alias) => alias.toLocaleLowerCase());
  if (aliases.length === 0 || aliases.length > 5
    || aliases.some((alias) => !alias || alias.length > 120 || /[\u0000-\u001f\u007f]/u.test(alias))
    || aliasKeys.some((key) => key === term.toLocaleLowerCase())
    || new Set(aliasKeys).size !== aliasKeys.length) {
    throw new Error("The Joko node returned invalid voice dictionary aliases.");
  }
  return Object.freeze({
    action: mobileVoiceDictionaryAction(value.action),
    term,
    aliases: Object.freeze(aliases),
    type: mobileVoiceDictionaryTermType(value.termType),
    confidence: value.confidence === VoiceInputDictionaryLearningConfidence.HIGH ? "high"
      : value.confidence === VoiceInputDictionaryLearningConfidence.MEDIUM ? "medium"
        : (() => { throw new Error("The Joko node returned unspecified voice dictionary confidence."); })()
  });
}

function mobileVoiceDictionaryAction(
  value: VoiceInputDictionaryLearningActionType
): MobileVoiceDictionaryLearningAction["action"] {
  switch (value) {
    case VoiceInputDictionaryLearningActionType.ADD_CANDIDATE: return "addCandidate";
    case VoiceInputDictionaryLearningActionType.ADD_ENTRY: return "addEntry";
    case VoiceInputDictionaryLearningActionType.UPDATE_ENTRY: return "updateEntry";
    case VoiceInputDictionaryLearningActionType.UNSPECIFIED:
      throw new Error("The Joko node returned an unspecified voice dictionary action.");
    default:
      throw new Error("The Joko node returned an invalid voice dictionary action.");
  }
}

function mobileVoiceDictionaryTermType(
  value: VoiceInputDictionaryTermType
): MobileVoiceDictionaryLearningAction["type"] {
  switch (value) {
    case VoiceInputDictionaryTermType.PRODUCT_NAME: return "productName";
    case VoiceInputDictionaryTermType.PROJECT_NAME: return "projectName";
    case VoiceInputDictionaryTermType.TECHNICAL_TERM: return "technicalTerm";
    case VoiceInputDictionaryTermType.PERSON_NAME: return "personName";
    case VoiceInputDictionaryTermType.TEAM_NAME: return "teamName";
    case VoiceInputDictionaryTermType.CODE_NAME: return "codeName";
    case VoiceInputDictionaryTermType.PHRASE: return "phrase";
    case VoiceInputDictionaryTermType.OTHER: return "other";
    case VoiceInputDictionaryTermType.UNSPECIFIED:
      throw new Error("The Joko node returned an unspecified voice dictionary term type.");
    default:
      throw new Error("The Joko node returned an invalid voice dictionary term type.");
  }
}

function learningEvidenceKey(value: string): string {
  return value.replace(/\s+/gu, " ").trim().toLocaleLowerCase();
}

export const mobileVoiceNetworkTesting = {
  adviceRequest: mobileVoiceDictionaryAdviceRequest,
  startRequest: mobileVoiceStartRequest,
  projectAction: projectMobileVoiceDictionaryAction,
  projectAdvice: projectMobileVoiceDictionaryAdvice
};

export const mobileRemoteDesktopNetworkTesting = Object.freeze({
  remoteDesktopPeerKey,
  validRemoteDesktopCursor,
  validRemoteDesktopDisplayModes
});
