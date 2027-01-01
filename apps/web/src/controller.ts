import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Code, ConnectError } from "@connectrpc/connect";
import { taskCaptureAddress } from "./region-capture-composer.js";
import { equals, toBinary } from "@bufbuild/protobuf";
import { cachedInboxForProfile, type RemoteInboxChoice } from "./task-inbox-sources.js";
import { webEntrySupported } from './desktop-linkspan-binding.js';
import { activateConnectionEntry, activeConnectionEntry, connectionEntryViews, initialConnectionEntries, mergeConnectionEntryDirectory,
  prepareEntryAndSave, prepareSelectedConnectionEntry, readConnectionEntryDirectory, resolvePreparedConnection, verifyConnectionEntry, entryReadiness, entryTransportUnavailable, acceptInvitedConnectionEntry, entriesNeedingRenewal,
  type ConnectionEntryOwner, type ConnectionEntryView, type SavedConnectionEntries } from '@joko/connection-transport/entries';
import { DeviceKind, equalSetupProviderReview, SetupMcpCredentialOfferSchema, SetupMcpCredentialTransferState, SetupMcpServerSchema,
  SetupBuiltinCredentialOfferSchema, SetupBuiltinCredentialSchema, SetupBuiltinCredentialTransferState,
  SetupPluginCredentialOfferSchema, SetupPluginCredentialSchema, SetupPluginCredentialTransferState, setupPluginCredentialId,
  SetupProviderCredentialOfferSchema, SetupProviderCredentialTransferState,
  SetupSshEnrollmentState, SetupSshHostSchema, parseConversationLink, parseNetworkMessageLink, readNetworkMessageLink, taskLinkSourceProfileId } from '@joko/contracts';
import { translate } from "./i18n.js";
import { currentHistoryForkTarget } from "./message-history-fork.js";
import { createConnectTransport } from '@joko/connection-transport';
import { DeviceAuthorizationReceiver, parseDeviceInvitation, bindDeviceInvitationTransport, type DeviceAuthorizationPort, type DeviceAuthorizationOwner } from '@joko/connection-transport/device-authorization';
import { createIrohClientIdentity, createTailcatClientIdentity, endpointIdentityTimeoutMs, isEndpointTrustError, rememberEndpointTrust, replaceEndpointTrust, trustedEndpointPublicKey, trustedEndpointTransportKind, trustedEndpointTransport } from "@joko/connection-transport";
import type { NativeTaskStatusLiveSource } from "./native-task-status-sources.js";
import { nativeTaskStatusProfileKey, type NativeTaskStatusRoute } from "./native-task-status-projection.js";
import { assertSavedConnectionOwner } from "./connection-owner.js";
import { flushPairedDraftOutbox, newDraftOriginCurrent, preparePairedNewDraftClear, type PairedDraftTask, type PairedNewDraftOrigin, type PendingPairedDraft } from "./paired-draft-outbox.js";
import type { NativeTaskStatusCompletionSource } from "./native-task-status-completion.js";
import { nativeTaskStatusAvatar } from "./native-task-status-avatar.js";
import { readDesktopMenuBarUsage, type DesktopMenuBarSource, type DesktopMenuBarUsage } from "./desktop-menu-bar.js";
import { bindPortableSessionImportApi } from "./portable-session-import-connection.js";
import { cancelPortableTaskImport, copyPortableTask, pendingTaskCopy, taskCopyDestination, taskCopyLookup, taskCopySourceSupported, type TaskCopyApi, type TaskCopyChannel, type TaskCopySelection } from "./task-copy-ui.js";
import { createSetupMigrationPlan, hasDesktopSetupSettings, isDesktopSetupGroupId, rendererPreferenceReview, setupCredentialChecklist, setupGroupReceipt, setupLocalPermissionChecklist, type ReviewedSetupSshHost, type SetupGroupOperation, type SetupMigrationApi } from "./setup-migration.js";
import { desktopRemoteDesktopApi } from "./desktop-remote-desktop.js";
import { createSetupSkillOperations, createSetupSkillsPreview } from "./setup-skill-migration.js";
import { createSetupExtensionOperations, createSetupExtensionsPreview } from "./setup-extension-migration.js";
import { createSetupGitOperations, createSetupGitPreview } from "./setup-extension-git.js";
import { createSetupMcpOperations, createSetupMcpPreview, type SetupMcpCredentialProgress } from "./setup-mcp-migration.js";
import { createSetupProviderOperations, createSetupProviderPreview, type SetupProviderCredentialProgress, type SetupProviderPreview } from "./setup-provider-migration.js";
import {
  exchangeSetupCredential, setupBuiltinCredentialItems, setupCredentialReceipts, setupCredentialReviews, setupPluginCredentialItems,
  type SetupBuiltinCredentialProgress, type SetupPluginCredentialProgress
} from "./setup-credential-migration.js";
import { resourceKindsForBackend } from "./resource-capabilities.js";
import { confirmPartnerGlanceTask, encodeRendererPreferences, samePartnerGlanceTask, type PartnerGlanceRow, type PartnerTaskGroup } from "@joko/contracts";
import { memoryTidyReceipt, type MemoryTidyApi } from "./memory-tidy.js";
import { firstPortablePreview } from "./setup-first-preview.js";
import { installSetupAppearanceHost } from "./setup-appearance-host.js";
import { bindExtensionSettingsOperationJournal, extensionSettingsProfileKey } from "./extension-settings-operation.js";
import type { AppDefaultModelUiPort } from "./app-default-model-ui.js";
import { RendererSettingsApprovals, createRendererSettingsHandler } from "./renderer-settings-bridge.js";
import type { SessionAccess, TaskSource } from "./task-sharing.js";
import type { TaskSharingApi } from "@joko/contracts";
import type { ProviderSharingApi, GetHostedAgentCatalogResponse } from "@joko/contracts";
import type { PartnerNetworkApi } from "./partner-network-api.js";
import type { PartnerIdentityApi } from "./partner-identity-api.js";
import type { InputHandoffApi } from "./input-handoff.js";
import type { ProviderGroupSettingsApi } from "./provider-group-settings.js";
import { desktopRemoteDesktopViewerOwner, openDesktopRemoteDesktopViewer } from "./remote-desktop-viewer-bridge.js";
import darkAppIconUrl from "@joko/brand-assets/icon-dark.svg?url";
import lightAppIconUrl from "@joko/brand-assets/icon-light.svg?url";
import { assertBrowserActionCurrent, WorkspaceHtmlExternalUnavailableError, type HttpLinkOpenOptions } from "./browser-action.js";
import { isWorkspaceHtmlPreviewVisible, WorkspaceHtmlAutoReload } from "./workspace-html-auto-reload.js";
import { contactsDraftOwnerMatches, type ContactsDraftOwner } from "./contacts-draft.js";
import {
  createOrchestratorGateway,
  discoverOrchestratorNodesAt,
  isBrowserFetchFailure,
  isUnauthenticatedError,
  probeOrchestratorOrigin,
  probeOrchestratorRuntimeActivityAt,
  type ExtensionBackgroundTaskView,
  type ExtensionNotificationKind,
  type ExtensionUiEffect,
  GatewayError,
  type GatewayConnectionState,
  type OrchestratorGateway
} from "./gateway.js";
import {
  DEFAULT_UI_PREFERENCES,
  LINK_OPEN_DEFAULTS,
  LocalState,
  type AutomaticConnectionTarget,
  type ComposerSendShortcutPreference,
  type ComposerFollowUpBehavior,
  type LinkOpenPreference,
  type LinkOpenKind,
  type MessageSearchSortPreference,
  type UiPreferences,
  type UiPreferencesMutation,
  personalizationPromptForOwner,
  withPersonalizationPrompt,
  withHomeUsageDashboard,
  withWorktreePreference,
  type WorktreePreference,
  withProjectWorktreeProfile,
  withWorktreeClutterSnoozedUntil,
  WORKTREE_CLUTTER_SNOOZE_MS
} from "./local-state.js";
import { isLoopbackHostname, normalizeOrchestratorOrigin } from "./connection-origin.js";
import { persistentWebSecretEncryptionAvailable, randomUuid, sha256Hex, sha256HexSync } from "./web-crypto.js";
import { normalizeNavigationWidth, type NavigationLayout } from "./navigation-layout.js";
import { retiredNewTaskProject, type RecentProject } from "./recent-projects.js";
import { parseWorkspaceFilesHash, workspaceFilesHash } from "./workspace-files-navigation.js";
import { requestWorkspaceDocumentLeave, workspaceRouteLeaveRequest } from "./workspace-document-lifecycle.js";
import { requestExtensionNavigationLeave } from "./extension-view-lifecycle.js";
import type {
  AppSnapshot,
  BrowserSettingsView,
  BrowserView,
  ComposerDraft,
  ConnectionProfile,
  PartnerProfileView,
  InboxTaskSource,
  DiscoveredOrchestratorView,
  FederatedSessionMessageSearchOutcome,
  InteractionView,
  Locale,
  LocalePreference,
  MachineCacheView,
  MachinePresenceView,
  OperationApi,
  PermissionMode,
  NativeSessionTreeView,
  NewSessionDraft,
  NewSessionDraftSelection,
  NewSessionLocalDraft,
  NewSessionModelRequest,
  PendingExtensionSuggestionView,
  PendingExtensionUseView,
  PendingHistoryRewind,
  PendingMessageEdit,
  PendingMessageFork,
  ScheduleDraft,
  ScheduleView,
  ScheduleHistoryPageView,
  SchedulerRuntimeView,
  SessionMessageSearchCollectionOptions,
  SessionView,
  SystemLocale,
  TargetWorktreeProbeView,
  Theme,
  TimelineHistoryCursorView,
  WorktreeSourceView
} from "./model.js";
import { beginScheduleDeletionReview, type ScheduleDeletionReview } from "./schedule-deletion.js";
import { summarizeWorktreeRemovalPreflights, withActiveLeadWarnings } from "./worktree-removal-preflight.js";
import { readHostSystemLocale, resolveLocalePreference } from "./system-locale.js";
import { appendTextToComposerDocument, composerDocumentKeepingQuotes } from "./composer-quote-document.js";
import { restoreRejectedComposerDraft } from "./composer-draft-recovery.js";
import { reviewRemoteSessionRemoval, type BeginRemoteSessionRemoval } from "./remote-session-removal.js";
import { bindTaskDeletions, confirmedScheduleDraftDeletions, watchTaskDeletions } from "./task-deletion-receipt.js";
import { bindTaskInputRecovery, offlineTaskInputSessionKey, replayOfflineTaskInputs, type TaskInputRecoveryApi } from "./task-input-admission.js";
import { offlineCreationTargetKey, offlineDialogueBackendKey, offlineDialogueDestination, queuedCreationDraft, queuedTaskCreationView, replayQueuedTaskCreations, type QueuedTaskCreationPresentation, type QueuedTaskCreationView } from "./offline-task-creation.js";
import type { DelayedNewSessionDraft } from "./new-session-flow.js";
import { sessionDraftSurface } from "./session-draft-surface.js";
import { readReferencedMessage, type ReferencedMessage } from "./referenced-message.js";
import { isSessionApplicationWindow, openSessionWindowFallback, validSessionWindowId } from "./session-window-navigation.js";
import { networkLinkRoute } from "./network-message-link.js";
import { observeGroupWindowMessages, partnerApplicationWindowIdentity, partnerWindowMatchesProfile } from "./partner-window-navigation.js";
import { emptySnapshot } from "./model.js";
import { visionBridgeToastStore } from "./vision-bridge-toast-store.js";
import {
  withAppShortcutOverride,
  type AppShortcutId,
  type AppShortcutOverrideValue
} from "./app-shortcuts.js";
import {
  applyAppearanceTypography,
  clampCodeSize,
  clampUiSize,
  clampWindowZoom,
  normalizeFontFamily,
  windowZoomAfterIntent,
  type WindowZoomIntent
} from "./appearance-settings.js";
import { pluginAppearanceSource, usePluginFonts } from "./plugin-fonts.js";
import { withoutPluginFonts, type FontRole } from "./appearance-typography.js";
import { executePluginAppearance, type PluginAppearanceRequest } from "./plugin-appearance.js";
import { subscribeAppearancePreferencesChange, withAppearanceProjection } from "./appearance-preference-sync.js";
import {
  subscribeAppShortcutPreferencesChange,
  withAppShortcutProjection
} from "./app-shortcut-preference-sync.js";
import {
  subscribeSessionNotificationPreferenceChange,
  withSessionNotificationPreference
} from "./session-notification-preference-sync.js";
import { subscribeLocalePreferenceChange, withLocalePreference } from "./locale-preference-sync.js";
import { subscribeConversationPreferencesChange, withConversationPreferences } from "./conversation-preference-sync.js";
import {
  withSidebarDisplayPreferences,
  withSidebarOwnerLayout,
  type SidebarDisplayPreferences,
  type SidebarOwnerLayoutUpdate
} from "./sidebar-layout.js";
import {
  layoutResetPersistsSessionSplit,
  publishClientLayoutResetOccurrence,
  resetClientLayout
} from "./client-layout-reset.js";
import type { ClientLayoutResetResult } from "./layout-reset-orchestration.js";
import {
  collectNavigationMessageMatches,
  machineCacheCanReplace,
  machineCacheFromSnapshot,
  normalizeMachineSelection,
  navigationProjectSessionIds,
  pinnedNavigationSessionIds,
  remoteMachineProfileKey,
  selectedReachableRemoteProfileIds,
  selectedMachineProfileIds,
  type MachineSelection
} from "./machine-federation.js";
import { matchesPartnerSourceTask, PartnerSourceDirectory, partnerSourceKey, resolvePartnerSourceProfile, resolvePartnerSourceSession, validatePartnerSourceOwner, validatePartnerSourceSession,
  type PartnerSourceTaskView, type PartnerSourceView } from "./partner-sources.js";
import { requestPartnerNavigationLeave } from "./partner-navigation-leave.js";
import { requestCatalogNavigationLeave } from "./catalog-navigation-leave.js";

const LIGHT_APP_ICON_URL = lightAppIconUrl;
const DARK_APP_ICON_URL = darkAppIconUrl;
const FAVICON_SIZE = 256;
let faviconRequest = 0;

export type ToolsTab = "browser" | "extensions" | "skills" | "resources" | "mcp" | "activity";
const TOOLS_TABS: readonly ToolsTab[] = ["browser", "extensions", "skills", "resources", "mcp", "activity"];

type PartnerDestination = "session" | "settings" | "preparation" |
  ({ readonly epoch: number; readonly revision: bigint; readonly name: string } &
    ({ readonly kind: "delete" | "duplicate" } | { readonly kind: "transfer"; readonly targetKey: string }));

// Passed once by an authenticated list click. A URL cannot start a roster action.
interface PartnerSelection {
  readonly sourceKey: string;
  readonly connectionGeneration: number;
  readonly serviceGeneration: string;
  readonly partnerId: string;
  readonly revision: string;
  readonly name: string;
}
export interface PartnerTransferSelection extends PartnerSelection {
  readonly kind: "transfer";
  readonly targetKey: string;
  readonly homeTargetId: string;
  readonly sessionId: string;
}
type PartnerRosterSelection = (PartnerSelection & { readonly kind: "delete" | "duplicate" })
  | (PartnerSelection & { readonly kind: "archived-settings" | "archived-delete"; readonly homeTargetId: string })
  | PartnerTransferSelection;

export type AppRoute =
  | { readonly kind: "sharedTask"; readonly joinId: string; readonly profileId: string }
  | { readonly kind: "session"; readonly profileId?: string; readonly serverId?: string; readonly sessionId?: string; readonly partnerId?: string; readonly messageId?: string; readonly messageEventId?: string; readonly openAtLatest?: true; readonly backgroundExtensionId?: string }
  | { readonly kind: "files"; readonly sessionId: string; readonly file?: string; readonly search?: string; readonly line?: number }
  | { readonly kind: "newSession"; readonly targetId?: string; readonly dialogueBackendId?: string; readonly recommendationNonce?: string; readonly initialModel?: NewSessionModelRequest; readonly contactsDraft?: ContactsDraftOwner }
  | { readonly kind: "projects"; readonly projectId?: string }
  | { readonly kind: "taskInbox" }
  | { readonly kind: "productFeedback"; readonly sessionId?: string }
  | { readonly kind: "partners"; readonly partnerId?: string; readonly profileId?: string; readonly preparation?: boolean; readonly groupId?: string; readonly groupSettings?: boolean; readonly groupMessage?: import("@joko/contracts").PartnerNetworkAlertDestination; readonly rosterSelection?: PartnerRosterSelection }
  | { readonly kind: "schedules"; readonly scheduleId?: string; readonly profileId?: string; readonly serverId?: string }
  | { readonly kind: "tools"; readonly profileId?: string; readonly tab?: ToolsTab; readonly extensionId?: string; readonly recommendationNonce?: string }
  | { readonly kind: "extensionMainView"; readonly extensionId: string; readonly profileId?: string; readonly serverId?: string }
  | { readonly kind: "settings" };

interface MachineSessionMessageTarget {
  readonly files?: Extract<AppRoute, { kind: "files" }>;
  readonly openAtLatest?: true;
  readonly serverId?: string;
  readonly expectedGeneration?: bigint;
  readonly isCurrent?: () => boolean;
  readonly partnerId?: string;
  readonly partnerTask?: { readonly partnerId: string; readonly revision: bigint; readonly row: PartnerGlanceRow };
  readonly messageId?: string;
  readonly messageEventId?: string;
}

interface MachineSessionRouteOwner {
  readonly hash: string;
  readonly locationHash: string;
  readonly navigationRevision: number;
}

interface NavigationHashHandoff {
  readonly rosterSelection?: PartnerRosterSelection;
  readonly groupMessage?: import("@joko/contracts").PartnerNetworkAlertDestination;
  readonly openAtLatest?: true;
  readonly targetHash: string;
  readonly rollbackHash: string;
  readonly requestId: number;
  readonly signal: AbortSignal;
  readonly isCurrent: () => boolean;
  readonly finish?: () => void;
}

interface ExtensionBackgroundTaskRead {
  readonly route: AppRoute;
  readonly navigationRevision: number | undefined;
  readonly connectionGeneration: number | undefined;
  readonly ownerGeneration: bigint;
  /** Missing view represents a completed read that did not confirm the task. */
  readonly view?: ExtensionBackgroundTaskView;
}

export interface BrowserInspectorFocusRequest {
  readonly sessionId: string;
  readonly browserId: string;
  readonly pageId: string;
  readonly requestId: number;
}

export interface RemotePartnerBinding {
  readonly profile: ConnectionProfile;
  readonly gateway: OrchestratorGateway;
  readonly local: LocalState;
  readonly epoch: number;
  readonly partnerId: string;
  readonly revision: bigint;
  readonly sessionId: string;
  readonly sessionGeneration: bigint;
  isCurrent(): boolean;
}

export interface RemotePartnerPaneInput {
  readonly binding: RemotePartnerBinding;
  readonly snapshot: AppSnapshot;
  readonly preferences: UiPreferences;
  readonly navigate: AppController["navigate"];
  readonly openConversationLink?: AppController["openConversationLink"];
}

export interface RemoteMachineLiveSnapshot {
  readonly profile: ConnectionProfile;
  readonly epoch: number;
  readonly snapshot: AppSnapshot;
}

export interface MultiDeviceScheduleApi {
  runSchedule(profileId: string, scheduleId: string, operationId?: string): Promise<void>;
  setScheduleEnabled(profileId: string, scheduleId: string, enabled: boolean): Promise<void>;
  saveSchedule(profileId: string, scheduleId: string | undefined, draft: ScheduleDraft): Promise<void>;
  beginRemoteDeletion(original: RemoteMachineLiveSnapshot, schedule: ScheduleView): ScheduleDeletionReview;
  markScheduleRunRead(profileId: string, scheduleId: string, triggerId: string, intent?: "viewed" | "explicit"): Promise<void>;
  markScheduleRunsRead(profileId: string, scheduleId: string): Promise<number>;
  markAllScheduleRunsRead(profileId: string): Promise<number>;
  acknowledgeSessionAttention(profileId: string, sessionId: string, cursor: TimelineHistoryCursorView): Promise<void>;
  acknowledgeSessionError(profileId: string, sessionId: string, cursor: TimelineHistoryCursorView): Promise<void>;
  deleteScheduleRun(profileId: string, scheduleId: string, triggerId: string): Promise<void>;
  restartScheduleRun(profileId: string, scheduleId: string, triggerId: string): Promise<void>;
  listScheduleRunHistory(profileId: string, scheduleId: string, pageToken?: string, pageSize?: number): Promise<ScheduleHistoryPageView>;
  getSchedulerRuntime(profileId: string, signal?: AbortSignal): Promise<SchedulerRuntimeView>;
  promoteScheduleToProject(profileId: string, scheduleId: string): Promise<void>;
  cloneProjectScheduleToUser(profileId: string, scheduleId: string, displayName: string): Promise<void>;
  removeProjectSchedule(profileId: string, scheduleId: string, keepPersonalCopy: boolean): Promise<void>;
  listPendingProjectAutomations(profileId: string, signal?: AbortSignal): Promise<readonly string[]>;
  reviewProjectAutomations(profileId: string, targetId: string, signal?: AbortSignal): Promise<import("@joko/contracts").ProjectAutomationPreview>;
  reconcileProjectAutomations(profileId: string, targetId: string, decision?: import("@joko/contracts").ProjectAutomationDecision): Promise<void>;
  probeTargetWorktree(profileId: string, targetId: string, signal?: AbortSignal): Promise<TargetWorktreeProbeView>;
  listTargetWorktreeSources(profileId: string, targetId: string, signal?: AbortSignal): Promise<readonly WorktreeSourceView[]>;
  refreshProfile(profileId: string): Promise<void>;
}

export interface ControllerState {
  readonly setupEntryGeneration?: number;
  readonly connectionEntries?: { readonly profileId: string; readonly entries: readonly ConnectionEntryView[]; readonly returnToPreferred: boolean; readonly notice?: string };
  readonly ready: boolean;
  readonly connectionState: GatewayConnectionState;
  /** Process-local occurrence of the currently selected Gateway object. */
  readonly connectionGeneration?: number;
  readonly profiles: readonly ConnectionProfile[];
  readonly machineCaches: readonly MachineCacheView[];
  readonly machinePresenceByProfile: Readonly<Record<string, MachinePresenceView>>;
  readonly remoteMachineSnapshots?: Readonly<Record<string, RemoteMachineLiveSnapshot>>;
  readonly nativeTaskStatusLiveSources?: readonly NativeTaskStatusLiveSource[];
  readonly partnerSources?: readonly PartnerSourceView[];
  readonly partnerWindowOwner?: JokoDesktopPartnerWindowOwner;
  readonly partnerWindowConnectionGeneration?: number;
  readonly activeProfile?: ConnectionProfile;
  readonly discoveredNodes: readonly DiscoveredOrchestratorView[];
  readonly discoveryState: "idle" | "discovering" | "ready";
  readonly discoveryError?: string;
  /** Present only when the trusted Desktop shell owns the local Orchestrator lifecycle. */
  readonly managedOrchestratorStatus: JokoDesktopManagedOrchestratorStatus | undefined;
  /** Whether an Auth Key can be protected across a full client restart. */
  readonly automaticConnectionAvailable: boolean;
  readonly snapshot: AppSnapshot;
  readonly extensionBackgroundTask?: ExtensionBackgroundTaskRead;
  readonly pairedDraftSessionIds?: ReadonlySet<string>;
  readonly taskSource?: TaskSource;
  readonly sessionAccess?: SessionAccess;
  readonly route: AppRoute;
  /** Non-persistent navigation occurrence; lets the same deep link re-emit focus. */
  readonly navigationRevision?: number;
  readonly machineRouteHandoffPending?: boolean;
  /** One-shot focus intent for an in-task Browser page in the Inspector. */
  readonly browserInspectorFocusRequest?: BrowserInspectorFocusRequest;
  readonly preferences: UiPreferences;
  /** OS-derived locale captured for this renderer owner; refreshed on the next app start. */
  readonly systemLocale: SystemLocale;
  /** Strict content locale resolved from the durable preference and system locale. */
  readonly effectiveLocale: Locale;
  readonly statusMessage?: string;
  readonly error?: string;
  readonly editorTextUpdate?: { readonly eventId: string; readonly sessionId: string; readonly text: string };
  readonly rejectedFirstInputRecovery?: {
    readonly eventId: number;
    readonly sessionId: string;
    readonly input: ComposerDraft;
    readonly draft: ComposerDraft;
    readonly revision: number;
  };
  readonly extensionNotifications: readonly {
    readonly eventId: string;
    readonly sessionId: string;
    readonly text: string;
    readonly kind: ExtensionNotificationKind;
  }[];
}

export function extensionBackgroundTaskForRoute(state: ControllerState): ExtensionBackgroundTaskRead | undefined {
  const task = state.extensionBackgroundTask;
  return task !== undefined && state.connectionState === "connected" && task.route === state.route
    && task.navigationRevision === state.navigationRevision && task.connectionGeneration === state.connectionGeneration
    && task.ownerGeneration === state.snapshot.generation ? task : undefined;
}

function offlineOrdinaryInputKey(snapshot: AppSnapshot, id: string, generation: bigint): string | undefined {
  const session = snapshot.sessions.find(item => item.id === id);
  if (session?.ordinaryInputRecovery !== true || generation < 1n || session.generation !== generation || session.archived || session.hidden
    || session.state === "closed" || session.collaborationWorker || session.derivationOrigin?.sideChat) return;
  const target = snapshot.targets.find(item => item.id === session.targetId && !item.archived);
  const backend = snapshot.backends.find(item => item.id === session.backendId);
  if (!target || backend?.capabilities.get("input.text")?.supported !== true) return;
  return JSON.stringify([offlineTaskInputSessionKey(session), target.revision.toString(), target.workspaceId, target.trusted, backend.instanceGeneration]);
}

export interface AppController extends OperationApi {
  readonly piReleases?: ReturnType<NonNullable<OrchestratorGateway["piReleaseApi"]>>;
  nativeTaskStatusCompletionSource?(route: NativeTaskStatusRoute): NativeTaskStatusCompletionSource | undefined;
  readonly deviceAuthorization?: DeviceAuthorizationPort;
  deviceAuthorizationOwner?(): DeviceAuthorizationOwner;
  serverAccess?(): import('@joko/connection-transport/server-access').ServerAccessClient;
  taskActivity?(): import('@joko/connection-transport').TaskActivityPort | undefined;
  openPairedDraft?(id: string, generation: bigint, signal: AbortSignal): Promise<import("@joko/connection-transport").PairedDraftBinding | undefined>;
  openNewComposerDraft?(signal: AbortSignal): Promise<import("@joko/connection-transport").PairedDraftBinding | undefined>;
  projectCreation?(signal?: AbortSignal): import("@joko/connection-transport").ProjectCreationClient | undefined;
  externalSessionImport?(signal?: AbortSignal): import("@joko/connection-transport").ExternalSessionImportClient | undefined;
  readonly readDesktopMenuBarUsage?: (source: DesktopMenuBarSource, signal: AbortSignal, refreshAccounts?: boolean) => Promise<DesktopMenuBarUsage>;
  readonly taskSharing?: TaskSharingApi;
  readonly inputHandoff?: InputHandoffApi;
  readonly providerSharing?: ProviderSharingApi;
  readonly partnerNetwork?: PartnerNetworkApi;
  readonly partnerIdentity?: PartnerIdentityApi;
  readonly providerGroups?: ProviderGroupSettingsApi;
  readonly readProviderSharingCatalog?: (signal: AbortSignal) => Promise<GetHostedAgentCatalogResponse>;
  readonly appDefaultModelUi?: AppDefaultModelUiPort;
  readonly startRendererSettings?: (signal: AbortSignal) => ReturnType<typeof createRendererSettingsHandler> | undefined;
  readonly state: ControllerState;
  /** True only when the Desktop-managed local Orchestrator reports shutdown-blocking work. */
  probeRuntimeActivity(): Promise<boolean>;
  connect(profile: ConnectionProfile, options?: ConnectionSelectionOptions): Promise<void>;
  refreshConnectionEntries?(profileId: string): Promise<void>;
  connectSavedInvitation?(link: string, automatic?: boolean, entryId?: string): Promise<void>;
  prepareConnectionEntry?(profileId: string, entryId: string): Promise<void>;
  selectConnectionEntry?(profileId: string, entryId: string): Promise<void>;
  setConnectionEntryPolicy?(profileId: string, backupIds: readonly string[], returnToPreferred: boolean): Promise<void>;
  pair(origin: string, code: string, deviceName: string, options?: ConnectionSelectionOptions): Promise<void>;
  trustEndpoint?(origin: string, endpointPublicKey: string, replace?: boolean, serverId?: string, endpointTransport?: import('@joko/connection-transport/trust').EndpointTransport): Promise<void>;
  createTailcatClient?(origin: string, endpointPublicKey: string, endpointTransport: import('@joko/connection-transport/trust').EndpointTransport): Promise<{ readonly publicKey: string }>;
  createIrohClient?(origin?: string, endpointPublicKey?: string, endpointTransport?: import('@joko/connection-transport/trust').EndpointTransport, mobileMode?: 'native' | 'relay'): Promise<{ readonly publicKey: string }>;
  disconnect(): Promise<void>;
  forgetProfile(profileId: string): Promise<void>;
  logoutProfile(profileId: string): Promise<void>;
  refreshDiscoveredNodes(): Promise<void>;
  refreshMachines(): Promise<void>;
  setMachineSelection(selection: MachineSelection): Promise<void>;
  switchMachine(profileId: string): Promise<void>;
  isMachineRouteHandoffPending?(): boolean;
  openMachineCatalog(profileId: string, tab: "extensions" | "skills", signal?: AbortSignal): Promise<boolean>;
  openMachineSchedules(profileId: string, scheduleId?: string, serverId?: string): Promise<void>;
  readonly multiDeviceSchedules?: MultiDeviceScheduleApi;
  openConversationLink?(value: string, newWindow: boolean, signal?: AbortSignal): Promise<void>;
  openMachineSession(profileId: string, sessionId: string, messageTarget?: MachineSessionMessageTarget): Promise<void>;
  readRemoteMessageLabel?(profileId: string, epoch: number, target: ReferencedMessage): Promise<string | null>;
  readRemoteSession?(profileId: string, sessionId: string, signal?: AbortSignal): Promise<SessionView | undefined>;
  renameRemoteSession?(profileId: string, sessionId: string, name: string): Promise<void>;
  markRemoteSessionUnread?(profileId: string, session: SessionView): Promise<void>;
  pinRemoteSession?(profileId: string, sessionId: string, pinned: boolean): Promise<void>;
  readonly beginRemoteSessionRemoval?: BeginRemoteSessionRemoval;
  applyRemoteInboxChoice?(profile: ConnectionProfile, source: InboxTaskSource, choice: RemoteInboxChoice): Promise<void>;
  remoteInboxOperation?(profile: ConnectionProfile, operationId: string, intent: import("@joko/contracts").ApplyOfflineInboxIntentMutation | undefined,
    signal: AbortSignal): Promise<import("@joko/contracts").Operation | undefined>;
  readonly taskCopy?: TaskCopyApi;
  readonly pairedSsh?: import("./paired-device-ssh.js").PairedSshApi;
  readonly setupMigration?: SetupMigrationApi;
  readonly setupSshHost?: ReviewedSetupSshHost;
  finishSetupSshHost?(selection: ReviewedSetupSshHost): void;
  readonly memoryTidy?: MemoryTidyApi;
  pinSourcePartner?(sourceKey: string, epoch: number, partner: import("./partner-sources.js").PartnerSourceRow): Promise<void>;
  refreshPartnerSource?(sourceKey: string): Promise<void>;
  withPartnerRosterRead: PartnerSourceDirectory["withRosterRead"];
  bindRemotePartner?(source: string, partnerId: string, signal: AbortSignal): Promise<RemotePartnerBinding>;
  openSourcePartner?(sourceKey: string, partnerId: string, destination: PartnerDestination): Promise<void>;
  readPartnerTransferSkills?(selection: PartnerTransferSelection, signal: AbortSignal): Promise<import("./partner-skill-transfer.js").TransferSkills>;
  readPartnerTransferContext?(selection: PartnerTransferSelection, signal: AbortSignal): Promise<import("@joko/contracts").MemoryPreferencesDetail>;
  readPartnerTransferCapabilities?(selection: PartnerTransferSelection, signal: AbortSignal): Promise<import("./partner-capability-transfer.js").TransferCapabilities>;
  readPartnerTransfer?(selection: PartnerTransferSelection, signal: AbortSignal): Promise<PartnerProfileView>;
  assertPartnerTransfer?(selection: PartnerTransferSelection, signal: AbortSignal): void;
  readSourcePartnerTasks?(sourceKey: string, partnerId: string, revision: bigint, signal: AbortSignal, assistant?: PartnerTaskGroup): Promise<PartnerSourceTaskView>;
  openSourcePartnerTask?(sourceKey: string, partnerId: string, revision: bigint, row: PartnerGlanceRow, signal: AbortSignal): Promise<void>;
  readSourcePartnerAvatar?(sourceKey: string, partnerId: string, revision: bigint, image: import("./partner-avatar.js").PartnerAvatarImageView, signal: AbortSignal): Promise<string>;
  searchRemoteSessionMessages(query: string, options?: RemoteSessionMessageSearchOptions): Promise<readonly FederatedSessionMessageSearchOutcome[]>;
  retryManagedOrchestrator(): Promise<void>;
  /** Consume only the not-yet-started automatic attempt for this app open. */
  cancelAutomaticConnectionAttempt(): void;
  setAutomaticConnectionEnabled(enabled: boolean): Promise<void>;
  navigate(route: AppRoute, options?: {
    readonly replace?: boolean;
    readonly exactHash?: string;
    readonly isCurrent?: () => boolean;
    readonly signal?: AbortSignal;
    readonly onWorkspaceLeaveCancel?: () => void;
    readonly onSettled?: () => void;
  }): void;
  setLocale(locale: LocalePreference): Promise<void>;
  setTheme(theme: Theme): Promise<void>;
  runPluginAppearance: PluginAppearanceRequest;
  setUiFamily(family: string): Promise<void>;
  setCodeFamily(family: string): Promise<void>;
  setTerminalFamily(family: string): Promise<void>;
  setUiSize(size: number): Promise<void>;
  setChatLayout(mode: "standard" | "wide", percent: number): Promise<void>;
  setCodeSize(size: number): Promise<void>;
  setTerminalSize(size: number | null): Promise<void>;
  changeWindowZoom(intent: WindowZoomIntent): Promise<number>;
  setComposerSendShortcut(shortcut: ComposerSendShortcutPreference): Promise<void>;
  setComposerFollowUpBehavior(behavior: ComposerFollowUpBehavior): Promise<void>;
  setMessageSearchSort(sort: MessageSearchSortPreference): Promise<void>;
  setMessageNavRailEnabled(enabled: boolean): Promise<void>;
  setShowIgnoredDirectories(enabled: boolean): Promise<void>;
  setWorktreeModelNaming(enabled: boolean): Promise<void>;
  setHomeUsageDashboard(enabled: boolean): Promise<void>;
  resetMessageNavRailEnabled(): Promise<void>;
  getPersonalizationPrompt(): string;
  setPersonalizationPrompt(value: string): Promise<void>;
  resetPersonalizationPrompt(): Promise<void>;
  setLinkOpenPreference(kind: LinkOpenKind, preference: LinkOpenPreference): Promise<void>;
  resetLinkOpenPreference(kind: LinkOpenKind): Promise<void>;
  setStreamFadeEnabled(enabled: boolean): Promise<void>;
  setPartnerReplyQuotesVisible?(enabled: boolean): Promise<void>;
  resetStreamFadeEnabled(): Promise<void>;
  setSessionNotificationsEnabled(enabled: boolean): Promise<void>;
  setWorktreePreference(projectKey: string, mode: WorktreePreference | "follow"): Promise<void>;
  setProjectWorktreeEnabled(projectKey: string, enabled: boolean): Promise<void>;
  setProjectWorktreeProfile(projectKey: string, profile: import("./model.js").WorktreeSparseProfileSelection | null): Promise<void>;
  snoozeWorktreeClutter(targetKey: string, untilMs?: number): Promise<void>;
  openHttpLink(url: string, options?: HttpLinkOpenOptions & { readonly sessionId?: string }): Promise<void>;
  openWorkspaceHtml(sessionId: string, workspaceId: string, path: string, options?: HttpLinkOpenOptions): Promise<void>;
  setSidebarDisplayPreferences(patch: Partial<SidebarDisplayPreferences>): Promise<void>;
  setSidebarOwnerLayout(update: SidebarOwnerLayoutUpdate): Promise<void>;
  /** Set a binding, null to disable it, or undefined to restore its default. */
  setAppShortcutOverride(id: AppShortcutId, value: AppShortcutOverrideValue | undefined): Promise<void>;
  resetAppShortcutOverrides(): Promise<void>;
  setInspectorOpen(open: boolean): Promise<void>;
  setNavigationOpen(open: boolean): Promise<void>;
  setNavigationLayout(layout: NavigationLayout): Promise<void>;
  synchronizeLayoutReset(): void;
  resetLayoutPreferences(): Promise<ClientLayoutResetResult>;
  dismissExtensionNotification(eventId: string): void;
  readDraft(sessionId: string): Promise<ComposerDraft | undefined>;
  saveDraft(sessionId: string, draft: ComposerDraft, paired?: PairedDraftTask): Promise<void>;
  readonly appendDetachedScreenshot?: import("./region-capture-composer.js").SaveDetachedCapture;
  readDraftSnapshot(sessionId: string): Promise<import("./local-state.js").ComposerDraftSnapshot>;
  saveDraftIfRevision(sessionId: string, draft: ComposerDraft, expectedRevision: number): Promise<number | undefined>;
  readPendingMessageFork(sessionId: string, eventId: string): Promise<PendingMessageFork | undefined>;
  forkMessage(record: PendingMessageFork, canDispatch: () => boolean, checkOnly?: boolean): Promise<string>;
  readonly messageEditDrafts: {
    read(sessionId: string): Promise<PendingMessageEdit | undefined>;
    stage(sessionId: string, edit: PendingMessageEdit, expectedDraftRevision: number): Promise<boolean>;
    finish(sessionId: string, operationId: string, recover: boolean): Promise<void>;
  };
  readonly historyRewindReceipts?: {
    read(sessionId: string, backendId: string, targetId: string): Promise<PendingHistoryRewind | undefined>;
    claim(record: PendingHistoryRewind): Promise<boolean>;
    finish(record: PendingHistoryRewind): Promise<void>;
  };
  readonly inputRecovery?: TaskInputRecoveryApi;
  readPendingSideChat?(sessionId: string): Promise<import("./model.js").PendingSideChatDraft | undefined>;
  savePendingSideChat?(sourceSessionId: string, expected: import("./model.js").PendingSideChatDraft | undefined, next: import("./model.js").PendingSideChatDraft | undefined): Promise<boolean>;
  adoptPendingSideChat?(record: import("./model.js").PendingSideChatDraft, child: { readonly sessionId: string; readonly generation: bigint },
    appendToExisting: boolean, isCurrent: () => boolean): Promise<"adopted" | "existing" | "stale">;
  restoreFirstInputDraft(sessionId: string, input: ComposerDraft): Promise<void>;
  readNewSessionDraft(): Promise<NewSessionLocalDraft | undefined>;
  saveNewSessionDraft(draft: NewSessionLocalDraft, paired?: PairedNewDraftOrigin): Promise<void>;
  clearNewSessionDraft(): Promise<void>;
  readonly taskTeams?: import("./new-task-team.js").TeamStorage;
  readTeamLeadInput?(record: import("./task-input-admission.js").PendingTaskInput, signal: AbortSignal): Promise<boolean>;
  readonly queuedTaskCreations?: {
    canQueue(selection: NewSessionDraftSelection): boolean;
    canStart?(selection: NewSessionDraftSelection): boolean;
    queue(draft: DelayedNewSessionDraft, source: NewSessionLocalDraft, lastSaved?: NewSessionLocalDraft, options?: {
      readonly presentation?: QueuedTaskCreationPresentation;
      readonly paired?: PairedNewDraftOrigin;
    }): Promise<void>;
    list(): Promise<readonly QueuedTaskCreationView[]>;
    subscribe(update: () => void): () => void;
    cancel(operationId: string): Promise<void>;
    restore(operationId: string): Promise<void>;
  };
  prepareContactsDialogue(...args: Parameters<OrchestratorGateway["prepareContactsDialogue"]>): ReturnType<OrchestratorGateway["prepareContactsDialogue"]>;
  prepareTeamDialogue?: OrchestratorGateway["prepareTeamDialogue"];
  readRecentProjects(): Promise<readonly RecentProject[]>;
  recordRecentProject(entry: RecentProject): Promise<readonly RecentProject[]>;
  removeRecentProject(entry: RecentProject): Promise<readonly RecentProject[]>;
  readPendingExtensionUse(): Promise<PendingExtensionUseView | undefined>;
  savePendingExtensionUse(value: PendingExtensionUseView): Promise<void>;
  clearPendingExtensionUse(): Promise<void>;
  readPendingExtensionSuggestion(nonce?: string): Promise<PendingExtensionSuggestionView | undefined>;
  savePendingExtensionSuggestion(value: PendingExtensionSuggestionView): Promise<void>;
  compareAndSetPendingExtensionSuggestion(expected: PendingExtensionSuggestionView, next?: PendingExtensionSuggestionView): Promise<boolean>;
  consumePendingExtensionSuggestion(nonce: string, contextKey: string): Promise<PendingExtensionSuggestionView | undefined>;
  readExtensionSuggestionHistory(): Promise<import("./local-state.js").ExtensionSuggestionHistory>;
}

export interface ConnectionSelectionOptions {
  readonly automatic?: boolean;
  readonly entryId?: string;
  readonly fromConnectionPage?: boolean;
}
function webEntryOwner(profile: ConnectionProfile): ConnectionEntryOwner {
  if (!profile.endpointPublicKey) throw new Error('The saved node has no trusted full public key.');
  return { profileId: profile.id, serverId: profile.serverId, deviceId: profile.deviceId, endpointPublicKey: profile.endpointPublicKey };
}

function withControllerPreferences(
  current: ControllerState,
  preferences: UiPreferences,
  systemLocale: SystemLocale
): ControllerState {
  const effectiveLocale = resolveLocalePreference(preferences.locale, systemLocale);
  return current.preferences === preferences && current.effectiveLocale === effectiveLocale
    ? current
    : { ...current, preferences, effectiveLocale };
}

// Embedded conversations use the original machine's existing live stream and its
// local draft partition. Only the outer controller owns window/global effects.
export function useAppController(pane?: RemotePartnerPaneInput): AppController {
  const [systemLocale] = useState<SystemLocale>(() => readHostSystemLocale(window));
  const [windowState, setState] = useState<ControllerState>({
    ready: false,
    connectionState: "disconnected",
    connectionGeneration: 0,
    profiles: [],
    machineCaches: [],
    machinePresenceByProfile: {},
    discoveredNodes: [],
    discoveryState: "idle",
    managedOrchestratorStatus: undefined,
    automaticConnectionAvailable: false,
    snapshot: emptySnapshot(),
    route: routeFromLocation(),
    navigationRevision: 0,
    preferences: DEFAULT_UI_PREFERENCES,
    systemLocale,
    effectiveLocale: resolveLocalePreference(DEFAULT_UI_PREFERENCES.locale, systemLocale),
    extensionNotifications: []
  });
  const paneRef = useRef(pane);
  paneRef.current = pane;
  const state = useMemo<ControllerState>(() => {
    if (!pane) return windowState;
    const { binding, preferences, snapshot } = pane;
    return { ...windowState, ready: true, connectionState: "connected", connectionGeneration: binding.epoch,
      activeProfile: binding.profile, profiles: [binding.profile], snapshot, preferences,
      effectiveLocale: resolveLocalePreference(preferences.locale, systemLocale),
      route: { kind: "session", sessionId: binding.sessionId, partnerId: binding.partnerId } };
  }, [windowState, pane, systemLocale]);
  const [windowZoomApplicationRevision, setWindowZoomApplicationRevision] = useState(0);
  const [ownerSnapshotLoad, setOwnerSnapshotLoad] = useState(0);
  const localRef = useRef<LocalState | undefined>(undefined);
  const activeProfileRef = useRef<ConnectionProfile | undefined>(state.activeProfile);
  activeProfileRef.current = state.activeProfile;
  const profilesRef = useRef<readonly ConnectionProfile[]>(state.profiles);
  profilesRef.current = state.profiles;
  const snapshotRef = useRef<AppSnapshot>(state.snapshot);
  snapshotRef.current = state.snapshot;
  const connectionStateRef = useRef<GatewayConnectionState>(state.connectionState);
  connectionStateRef.current = state.connectionState;
  const machinePresenceByProfileRef = useRef(state.machinePresenceByProfile);
  machinePresenceByProfileRef.current = state.machinePresenceByProfile;
  const routeRef = useRef<AppRoute>(state.route);
  const navigationRevisionRef = useRef(state.navigationRevision ?? 0);
  const navigationHashHandoffRef = useRef<NavigationHashHandoff | undefined>(undefined);
  const navigationRequestRef = useRef(0);
  const navigationAbortRef = useRef<AbortController | undefined>(undefined);
  const connectionLeaveRef = useRef<AbortController | undefined>(undefined);
  const browserInspectorRequestRef = useRef(0);
  routeRef.current = state.route;
  const preferencesRef = useRef<UiPreferences>(DEFAULT_UI_PREFERENCES);
  preferencesRef.current = state.preferences;
  const preferenceOperationTailRef = useRef<Promise<void>>(Promise.resolve());
  const appearancePreferenceSyncOwnerRef = useRef(0);
  const appearancePreferenceHintRevisionRef = useRef(0);
  const appShortcutPreferenceSyncOwnerRef = useRef(0);
  const appShortcutPreferenceHintRevisionRef = useRef(0);
  const sessionNotificationPreferenceSyncOwnerRef = useRef(0);
  const sessionNotificationPreferenceHintRevisionRef = useRef(0);
  const localePreferenceSyncOwnerRef = useRef(0);
  const localePreferenceHintRevisionRef = useRef(0);
  const conversationPreferenceSyncOwnerRef = useRef(0);
  const conversationPreferenceHintRevisionRef = useRef(0);
  const gatewayRef = useRef<OrchestratorGateway | undefined>(undefined);
  const gatewayGenerationRef = useRef(0);
  const binding = pane?.binding;
  if (binding) {
    localRef.current = binding.local;
    gatewayRef.current = binding.gateway;
    gatewayGenerationRef.current = binding.epoch;
  }
  useLayoutEffect(() => {
    if (!binding) return;
    gatewayRef.current = binding.gateway;
    localRef.current = binding.local;
    connectionStateRef.current = "connected";
    return () => {
      gatewayRef.current = undefined;
      localRef.current = undefined;
      connectionStateRef.current = "disconnected";
    };
  }, [binding]);
  const htmlPreviewsRef = useRef(new Map<string, {
    gateway: OrchestratorGateway; gatewayGeneration: number; browserId: string; browserGeneration: bigint;
    sessionId: string; targetId: string; sessionGeneration: bigint; ownerDocument: Document; ownerHash: string | undefined;
    reload: WorkspaceHtmlAutoReload;
  }>());
  const extensionUiEffectLedgerRef = useRef(new Map<string, true>());
  const latestExtensionEditorEffectRef = useRef(new Map<string, string>());
  const extensionTitleSessionRef = useRef<string | undefined>(undefined);
  const automaticPreferenceIntentRef = useRef(0);
  const discoveryGenerationRef = useRef(0);
  const discoveryAbortRef = useRef<AbortController | undefined>(undefined);
  const startupAutoConnectRef = useRef<ConnectionProfile | undefined>(undefined);
  const partnerWindowOwnerRef = useRef<JokoDesktopPartnerWindowOwner | undefined>(undefined);
  const startupManagedLocalAutoPendingRef = useRef(false);
  const explicitDisconnectRef = useRef(false);
  const entryAttemptRef = useRef<AbortController | undefined>(undefined);
  const forgottenProfilesRef = useRef(new Set<string>());
  const entryLastSwitchRef = useRef(0);
  const managedRetryRef = useRef(false);
  const machineRefreshGenerationRef = useRef(0);
  const machineCacheAuthorityRef = useRef(new Map<string, MachineCacheAuthority>());
  const machineRefreshPromiseRef = useRef<Promise<void> | undefined>(undefined);
  const machineFailureBackoffRef = useRef(new Map<string, { readonly failures: number; readonly retryAt: number; readonly profileKey?: string }>());
  const machineSwitchIntentRef = useRef(0);
  const machineRouteHandoffRef = useRef<{ readonly isCurrent: () => boolean } | undefined>(undefined);
  const remoteMachineGatewayEpochRef = useRef(0);
  const partnerDirectoryRef = useRef<PartnerSourceDirectory | undefined>(undefined);
  if (partnerDirectoryRef.current === undefined) {
    let storage: Storage | undefined;
    try { storage = window.localStorage; } catch { /* The display cache is optional. */ }
    partnerDirectoryRef.current = new PartnerSourceDirectory({
      probe: async (profile, signal) => {
        const local = requireLocal(localRef.current);
        await local.loadEndpointTransport(profile);
        signal.throwIfAborted();
        rememberEndpointTrust(profile);
        return probeOrchestratorOrigin(profile.origin, AbortSignal.any([
          signal, AbortSignal.timeout(endpointIdentityTimeoutMs(profile.transportKind ?? "https"))
        ]));
      },
      readAuthKey: profile => requireLocal(localRef.current).readAuthKey(profile),
      createGateway: createOrchestratorGateway,
      ...(storage === undefined ? {} : { storage }),
      publish: partnerSources => setState(current => ({ ...current, partnerSources }))
    });
  }
  const remoteMachineGatewaysRef = useRef(new Map<string, {
    readonly epoch: number;
    readonly profileKey: string;
    liveEpoch?: number;
    gateway?: OrchestratorGateway;
    connected: boolean;
    snapshot?: AppSnapshot;
    partners?: NativeTaskStatusLiveSource["partners"];
    artworkByPartnerId?: Readonly<Record<string, string>>;
    failures: number;
    retryTimer?: number;
    activityTimer?: number;
    deletions?: ReturnType<typeof bindTaskDeletions>;
    stopDeletions?: () => void;
  }>());

  const enqueuePreferenceOperation = useCallback(<T,>(operation: () => Promise<T>): Promise<T> => {
    const scheduled = preferenceOperationTailRef.current.then(operation, operation);
    preferenceOperationTailRef.current = scheduled.then(() => undefined, () => undefined);
    return scheduled;
  }, []);
  const enqueueAppearancePreferenceRefresh = useCallback((owner: number, requestRevision: number): void => {
    void enqueuePreferenceOperation(async () => {
      if (appearancePreferenceSyncOwnerRef.current !== owner
        || appearancePreferenceHintRevisionRef.current !== requestRevision) return;
      const local = localRef.current;
      if (local === undefined) return;
      const durable = (await local.readPreferences()) ?? DEFAULT_UI_PREFERENCES;
      if (appearancePreferenceSyncOwnerRef.current !== owner
        || appearancePreferenceHintRevisionRef.current !== requestRevision) return;
      const previous = preferencesRef.current;
      const next = withAppearanceProjection(previous, durable);
      if (next !== previous) {
        preferencesRef.current = next;
        setState((current) => {
          const projected = current.preferences === previous
            ? next
            : withAppearanceProjection(current.preferences, durable);
          return projected === current.preferences ? current : withControllerPreferences(current, projected, systemLocale);
        });
      }
      // The content-free hint cannot distinguish a zoom change whose durable
      // value matches this renderer's last committed React snapshot. Reapply
      // every accepted confirmed appearance read so batched intermediate
      // projections cannot leave the shared native zoom stale.
      setWindowZoomApplicationRevision((revision) => revision + 1);
    }).catch(() => undefined);
  }, [enqueuePreferenceOperation, systemLocale]);
  const enqueueAppShortcutPreferenceRefresh = useCallback((owner: number, requestRevision: number): void => {
    void enqueuePreferenceOperation(async () => {
      if (appShortcutPreferenceSyncOwnerRef.current !== owner
        || appShortcutPreferenceHintRevisionRef.current !== requestRevision) return;
      const local = localRef.current;
      if (local === undefined) return;
      const durable = (await local.readPreferences()) ?? DEFAULT_UI_PREFERENCES;
      if (appShortcutPreferenceSyncOwnerRef.current !== owner
        || appShortcutPreferenceHintRevisionRef.current !== requestRevision) return;
      const previous = preferencesRef.current;
      const next = withAppShortcutProjection(previous, durable);
      if (next === previous) return;
      preferencesRef.current = next;
      setState((current) => {
        const projected = current.preferences === previous
          ? next
          : withAppShortcutProjection(current.preferences, durable);
        return projected === current.preferences ? current : withControllerPreferences(current, projected, systemLocale);
      });
    }).catch(() => undefined);
  }, [enqueuePreferenceOperation, systemLocale]);
  const enqueueSessionNotificationPreferenceRefresh = useCallback((owner: number, requestRevision: number): void => {
    void enqueuePreferenceOperation(async () => {
      if (sessionNotificationPreferenceSyncOwnerRef.current !== owner
        || sessionNotificationPreferenceHintRevisionRef.current !== requestRevision) return;
      const local = localRef.current;
      if (local === undefined) return;
      const durable = (await local.readPreferences()) ?? DEFAULT_UI_PREFERENCES;
      if (sessionNotificationPreferenceSyncOwnerRef.current !== owner
        || sessionNotificationPreferenceHintRevisionRef.current !== requestRevision) return;
      const previous = preferencesRef.current;
      const next = withSessionNotificationPreference(previous, durable);
      if (next === previous) return;
      preferencesRef.current = next;
      setState((current) => {
        const projected = current.preferences === previous
          ? next
          : withSessionNotificationPreference(current.preferences, durable);
        return projected === current.preferences ? current : withControllerPreferences(current, projected, systemLocale);
      });
    }).catch(() => undefined);
  }, [enqueuePreferenceOperation, systemLocale]);
  const enqueueLocalePreferenceRefresh = useCallback((owner: number, requestRevision: number): void => {
    void enqueuePreferenceOperation(async () => {
      if (localePreferenceSyncOwnerRef.current !== owner
        || localePreferenceHintRevisionRef.current !== requestRevision) return;
      const local = localRef.current;
      if (local === undefined) return;
      const durable = (await local.readPreferences()) ?? DEFAULT_UI_PREFERENCES;
      if (localePreferenceSyncOwnerRef.current !== owner
        || localePreferenceHintRevisionRef.current !== requestRevision) return;
      const previous = preferencesRef.current;
      const next = withLocalePreference(previous, durable);
      if (next === previous) return;
      preferencesRef.current = next;
      setState((current) => {
        const projected = current.preferences === previous
          ? next
          : withLocalePreference(current.preferences, durable);
        return projected === current.preferences ? current : withControllerPreferences(current, projected, systemLocale);
      });
    }).catch(() => undefined);
  }, [enqueuePreferenceOperation, systemLocale]);

  const enqueueConversationPreferenceRefresh = useCallback((owner: number, requestRevision: number): void => {
    void enqueuePreferenceOperation(async () => {
      if (conversationPreferenceSyncOwnerRef.current !== owner
        || conversationPreferenceHintRevisionRef.current !== requestRevision) return;
      const local = localRef.current;
      if (local === undefined) return;
      const durable = (await local.readPreferences()) ?? DEFAULT_UI_PREFERENCES;
      if (conversationPreferenceSyncOwnerRef.current !== owner
        || conversationPreferenceHintRevisionRef.current !== requestRevision) return;
      const previous = preferencesRef.current;
      const next = withConversationPreferences(previous, durable);
      if (next === previous) return;
      preferencesRef.current = next;
      setState((current) => {
        const projected = current.preferences === previous
          ? next
          : withConversationPreferences(current.preferences, durable);
        return projected === current.preferences ? current : withControllerPreferences(current, projected, systemLocale);
      });
    }).catch(() => undefined);
  }, [enqueuePreferenceOperation, systemLocale]);

  useEffect(() => {
    const routeSessionId = extensionUiRouteSessionId(state.route);
    if (extensionTitleSessionRef.current === undefined || extensionTitleSessionRef.current === routeSessionId) return;
    extensionTitleSessionRef.current = undefined;
    document.title = "Joko";
  }, [state.route]);

  useEffect(() => {
    if (pane) return;
    let cancelled = false;
    let appearanceSyncLive = false;
    let appShortcutSyncLive = false;
    let sessionNotificationSyncLive = false;
    let localeSyncLive = false;
    let conversationSyncLive = false;
    const appearanceSyncOwner = ++appearancePreferenceSyncOwnerRef.current;
    appearancePreferenceHintRevisionRef.current = 0;
    const appShortcutSyncOwner = ++appShortcutPreferenceSyncOwnerRef.current;
    appShortcutPreferenceHintRevisionRef.current = 0;
    const sessionNotificationSyncOwner = ++sessionNotificationPreferenceSyncOwnerRef.current;
    sessionNotificationPreferenceHintRevisionRef.current = 0;
    const localeSyncOwner = ++localePreferenceSyncOwnerRef.current;
    localePreferenceHintRevisionRef.current = 0;
    const conversationSyncOwner = ++conversationPreferenceSyncOwnerRef.current;
    conversationPreferenceHintRevisionRef.current = 0;
    const closeAppearancePreferenceSync = subscribeAppearancePreferencesChange(() => {
      const requestRevision = ++appearancePreferenceHintRevisionRef.current;
      if (appearanceSyncLive) enqueueAppearancePreferenceRefresh(appearanceSyncOwner, requestRevision);
    });
    const closeAppShortcutPreferenceSync = subscribeAppShortcutPreferencesChange(() => {
      const requestRevision = ++appShortcutPreferenceHintRevisionRef.current;
      if (appShortcutSyncLive) enqueueAppShortcutPreferenceRefresh(appShortcutSyncOwner, requestRevision);
    });
    const closeSessionNotificationPreferenceSync = subscribeSessionNotificationPreferenceChange(() => {
      const requestRevision = ++sessionNotificationPreferenceHintRevisionRef.current;
      if (sessionNotificationSyncLive) {
        enqueueSessionNotificationPreferenceRefresh(sessionNotificationSyncOwner, requestRevision);
      }
    });
    const closeLocalePreferenceSync = subscribeLocalePreferenceChange(() => {
      const requestRevision = ++localePreferenceHintRevisionRef.current;
      if (localeSyncLive) enqueueLocalePreferenceRefresh(localeSyncOwner, requestRevision);
    });
    const initialAppearanceRevision = appearancePreferenceHintRevisionRef.current;
    const closeConversationPreferenceSync = subscribeConversationPreferencesChange(() => {
      const requestRevision = ++conversationPreferenceHintRevisionRef.current;
      if (conversationSyncLive) enqueueConversationPreferenceRefresh(conversationSyncOwner, requestRevision);
    });
    const initialAppShortcutRevision = appShortcutPreferenceHintRevisionRef.current;
    const initialSessionNotificationRevision = sessionNotificationPreferenceHintRevisionRef.current;
    const initialLocaleRevision = localePreferenceHintRevisionRef.current;
    const initialConversationRevision = conversationPreferenceHintRevisionRef.current;
    let stopSetupAppearance: (() => void) | undefined;
    void LocalState.open().then(async (local) => {
      const desktop = window.jokoDesktop;
      if (!cancelled && desktop?.setupAppearance) stopSetupAppearance = installSetupAppearanceHost(desktop.setupAppearance, local, async () => {
        await withDesktopWindowThemeLock(async () => {
          const value = await local.readPreferences();
          if (!cancelled && value) await desktop.window?.mirrorTheme?.(value.theme);
        });
      });
      const startupSearch = window.location.search;
      const startupQuery = new URLSearchParams(startupSearch);
      const desktopSessionWindow = desktop !== undefined && startupQuery.has("sessionWindow");
      const bootSessionId = desktopSessionWindow && isSessionApplicationWindow(window.location) ? startupQuery.get("bootSession") : null;
      const requestedPartner = partnerApplicationWindowIdentity(window.location);
      const [persistedProfiles, machineCaches, preferences, managedStatus, automaticConnectionAvailable, bootOwner, nativePartnerOwner] = await Promise.all([
        local.listProfiles(),
        local.listMachineCaches(),
        local.readPreferences(),
        readDesktopManagedOrchestratorStatus(),
        automaticConnectionPersistenceAvailable(),
        bootSessionId === null ? undefined : desktop?.sessionWindows?.getOwner?.().catch(() => undefined),
        requestedPartner === undefined ? undefined : desktop?.sessionWindows?.getPartnerOwner().catch(() => undefined)
      ]);
      if (cancelled) return;
      let profiles = persistedProfiles;
      let effectivePreferences = preferences ?? DEFAULT_UI_PREFERENCES;
      if (effectivePreferences.automaticConnectionTarget !== undefined && !automaticConnectionAvailable && window.jokoDesktop === undefined) {
        effectivePreferences = await local.mutatePreferences((current) => ({
          ...current,
          automaticConnectionTarget: undefined
        }));
        if (cancelled) return;
      }
      let managedProfile: ConnectionProfile | undefined;
      let managedBootstrapError: string | undefined;
      let effectiveManagedStatus = managedStatus;
      const managedConnection = effectiveManagedStatus?.state === "ready" ? effectiveManagedStatus.connection : undefined;
      if (managedConnection !== undefined) {
        try {
          managedProfile = managedConnectionProfile(managedConnection, persistedProfiles);
          const staleManagedProfiles = persistedProfiles.filter((profile) => profile.managedLocal === true && profile.id !== managedProfile!.id);
          await Promise.all(staleManagedProfiles.map((profile) => local.deleteProfile(profile.id)));
          if (cancelled) return;
          profiles = [
            ...persistedProfiles.filter((profile) => profile.managedLocal !== true && profile.id !== managedProfile!.id),
            managedProfile
          ];
        } catch (error) {
          managedProfile = undefined;
          managedBootstrapError = messageOf(error);
          effectiveManagedStatus = managedRecoveryStatus("identityConflict");
        }
      }
      const startupRoute = routeRef.current;
      const expectedServerId = !desktopSessionWindow && (startupRoute.kind === "session" || startupRoute.kind === "extensionMainView")
        ? startupRoute.serverId : undefined;
      const routedProfileId = startupRoute.kind === "session" && expectedServerId !== undefined
        ? taskLinkSourceProfileId(profiles.map(profile => ({ profileId: profile.id, serverId: profile.serverId })), undefined, startupRoute.profileId, expectedServerId)
        : startupRoute.kind === "session" || startupRoute.kind === "partners" || startupRoute.kind === "tools" || startupRoute.kind === "extensionMainView" ? startupRoute.profileId : undefined;
      const bootProfileId = bootOwner !== undefined && bootOwner.sessionId === bootSessionId
        && window.location.search === startupSearch && window.jokoDesktop === desktop ? bootOwner.profileId : undefined;
      const bootAnchorRoute: AppRoute | undefined = bootProfileId !== undefined
        && bootOwner !== undefined
        && startupRoute.kind === "session"
        && startupRoute.sessionId === bootOwner.sessionId
        && startupRoute.messageEventId === undefined
        && startupRoute.messageId === undefined
        && (bootOwner.messageEventId !== undefined || bootOwner.messageId !== undefined)
        ? {
            ...startupRoute,
            ...(bootOwner.messageEventId !== undefined && validSessionWindowId(bootOwner.messageEventId)
              ? { messageEventId: bootOwner.messageEventId }
              : {}),
            ...(bootOwner.messageId !== undefined && validSessionWindowId(bootOwner.messageId)
              ? { messageId: bootOwner.messageId }
              : {})
          }
        : undefined;
      if (bootAnchorRoute !== undefined) routeRef.current = bootAnchorRoute;
      const partnerOwner = requestedPartner !== undefined && nativePartnerOwner !== undefined
        && requestedPartner.kind === nativePartnerOwner.kind && requestedPartner.conversationId === nativePartnerOwner.conversationId
        && requestedPartner.profileId === nativePartnerOwner.profileId && requestedPartner.serverId === nativePartnerOwner.serverId
        && window.location.search === startupSearch && window.location.hash === "" && window.jokoDesktop === desktop
        ? nativePartnerOwner : undefined;
      partnerWindowOwnerRef.current = partnerOwner;
      const startupProfileId = requestedPartner !== undefined ? partnerOwner?.profileId
        : desktopSessionWindow ? bootProfileId : routedProfileId;
      const startupProfile = profiles.find(profile => profile.id === startupProfileId);
      const automaticProfile = requestedPartner !== undefined
        ? partnerOwner !== undefined && partnerWindowMatchesProfile(partnerOwner, startupProfile) ? startupProfile : undefined
        : startupProfileId !== undefined
        ? expectedServerId === undefined || expectedServerId === startupProfile?.serverId ? startupProfile : undefined
        : (!desktopSessionWindow && expectedServerId === undefined && automaticConnectionAvailable
        ? automaticConnectionProfile(effectivePreferences.automaticConnectionTarget, profiles, effectiveManagedStatus)
        : undefined);
      startupAutoConnectRef.current = automaticProfile;
      startupManagedLocalAutoPendingRef.current = automaticConnectionAvailable
        && !desktopSessionWindow
        && requestedPartner === undefined
        && routedProfileId === undefined
        && effectivePreferences.automaticConnectionTarget?.kind === "managedLocal"
        && automaticProfile === undefined
        && effectiveManagedStatus?.state === "starting";
      let observedAppearanceRevision = initialAppearanceRevision;
      let observedAppShortcutRevision = initialAppShortcutRevision;
      let observedSessionNotificationRevision = initialSessionNotificationRevision;
      let observedLocaleRevision = initialLocaleRevision;
      let observedConversationRevision = initialConversationRevision;
      while (!cancelled && (observedAppearanceRevision !== appearancePreferenceHintRevisionRef.current
        || observedAppShortcutRevision !== appShortcutPreferenceHintRevisionRef.current
        || observedSessionNotificationRevision !== sessionNotificationPreferenceHintRevisionRef.current
        || observedLocaleRevision !== localePreferenceHintRevisionRef.current
        || observedConversationRevision !== conversationPreferenceHintRevisionRef.current)) {
        const nextAppearanceRevision = appearancePreferenceHintRevisionRef.current;
        const nextAppShortcutRevision = appShortcutPreferenceHintRevisionRef.current;
        const nextSessionNotificationRevision = sessionNotificationPreferenceHintRevisionRef.current;
        const nextLocaleRevision = localePreferenceHintRevisionRef.current;
        const nextConversationRevision = conversationPreferenceHintRevisionRef.current;
        const refreshAppearance = observedAppearanceRevision !== nextAppearanceRevision;
        const refreshAppShortcuts = observedAppShortcutRevision !== nextAppShortcutRevision;
        const refreshSessionNotification = observedSessionNotificationRevision !== nextSessionNotificationRevision;
        const refreshLocale = observedLocaleRevision !== nextLocaleRevision;
        const refreshConversation = observedConversationRevision !== nextConversationRevision;
        observedAppearanceRevision = nextAppearanceRevision;
        observedAppShortcutRevision = nextAppShortcutRevision;
        observedSessionNotificationRevision = nextSessionNotificationRevision;
        observedLocaleRevision = nextLocaleRevision;
        observedConversationRevision = nextConversationRevision;
        const durable = (await local.readPreferences()) ?? DEFAULT_UI_PREFERENCES;
        if (refreshAppearance) effectivePreferences = withAppearanceProjection(effectivePreferences, durable);
        if (refreshAppShortcuts) effectivePreferences = withAppShortcutProjection(effectivePreferences, durable);
        if (refreshSessionNotification) {
          effectivePreferences = withSessionNotificationPreference(effectivePreferences, durable);
        }
        if (refreshLocale) effectivePreferences = withLocalePreference(effectivePreferences, durable);
        if (refreshConversation) effectivePreferences = withConversationPreferences(effectivePreferences, durable);
      }
      if (cancelled) return;
      const mirrorWindowTheme = desktop?.window?.mirrorTheme;
      if (mirrorWindowTheme !== undefined) {
        void withDesktopWindowThemeLock(async () => {
          if (cancelled) return;
          const saved = await local.readPreferences();
          if (!cancelled) await mirrorWindowTheme(saved?.theme ?? DEFAULT_UI_PREFERENCES.theme);
        }).catch(() => undefined);
      }
      localRef.current = local;
      preferencesRef.current = effectivePreferences;
      setState((current) => ({
        ...current,
        ready: true,
        profiles,
        machineCaches: machineCaches.filter((cache) => profiles.some((profile) => profile.id === cache.profileId)),
        machinePresenceByProfile: Object.fromEntries(profiles.map((profile) => [profile.id, "checking"] as const)),
        ...(effectiveManagedStatus === undefined ? {} : { managedOrchestratorStatus: effectiveManagedStatus }),
        automaticConnectionAvailable,
        preferences: effectivePreferences,
        systemLocale,
        effectiveLocale: resolveLocalePreference(effectivePreferences.locale, systemLocale),
        ...(partnerOwner === undefined ? {} : { partnerWindowOwner: partnerOwner }),
        ...(bootAnchorRoute === undefined ? {} : { route: bootAnchorRoute }),
        ...(managedBootstrapError === undefined ? {} : { error: managedBootstrapError }),
        ...(automaticProfile === undefined ? {} : { activeProfile: automaticProfile, connectionState: "connecting" as const })
      }));
      appearanceSyncLive = true;
      appShortcutSyncLive = true;
      sessionNotificationSyncLive = true;
      localeSyncLive = true;
      conversationSyncLive = true;
    }).catch((error: unknown) => {
      if (!cancelled) setState((current) => ({ ...current, ready: true, error: messageOf(error) }));
    });
    const commitRoute = (route: AppRoute): void => {
      explicitDisconnectRef.current = false;
      routeRef.current = route;
      const navigationRevision = ++navigationRevisionRef.current;
      setState((current) => ({
        ...current,
        route,
        navigationRevision
      }));
    };
    const onHashChange = (event: HashChangeEvent): void => {
      const requestedHash = window.location.hash;
      if (partnerApplicationWindowIdentity(window.location) !== undefined) {
        if (requestedHash !== "") window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
        return;
      }
      if (event.newURL !== "") {
        try {
          if (new URL(event.newURL).hash !== requestedHash) return;
        } catch {
          return;
        }
      }
      const next = routeFromLocation();
      connectionLeaveRef.current?.abort();
      const handoff = navigationHashHandoffRef.current;
      if (handoff?.targetHash === requestedHash) {
        navigationHashHandoffRef.current = undefined;
        const current = navigationRequestRef.current === handoff.requestId
          && !handoff.signal.aborted
          && safeNavigationOwnerCurrent(handoff.isCurrent);
        if (navigationRequestRef.current === handoff.requestId) navigationAbortRef.current = undefined;
        if (!current) {
          window.history.replaceState(window.history.state, "", handoff.rollbackHash);
          handoff.finish?.();
          return;
        }
        commitRoute(next.kind === "partners" && handoff.groupMessage && next.groupId === handoff.groupMessage.groupId
          ? { ...next, groupMessage: handoff.groupMessage, profileId: handoff.groupMessage.profileId }
          : next.kind === "partners" && handoff.rosterSelection ? { ...next, rosterSelection: handoff.rosterSelection }
          : next.kind === "session" && handoff.openAtLatest ? { ...next, openAtLatest: true } : next);
        handoff.finish?.();
        return;
      }
      navigationAbortRef.current?.abort();
      navigationAbortRef.current = undefined;
      navigationHashHandoffRef.current = undefined;
      const requestId = ++navigationRequestRef.current;
      const leave = workspaceRouteLeaveRequest(routeRef.current, next);
      const requestAbort = new AbortController();
      const leavePartner = requestPartnerNavigationLeave(requestAbort.signal);
      const leaveExtension = requestExtensionNavigationLeave(activeProfileRef.current, routeRef.current, next, requestAbort.signal);
      if (leave === undefined && leavePartner === undefined && leaveExtension === undefined) { commitRoute(next); return; }
      navigationAbortRef.current = requestAbort;
      let currentHash = appRouteHash(routeRef.current);
      if (event.oldURL !== "") {
        try {
          currentHash = new URL(event.oldURL).hash || currentHash;
        } catch {
          // Synthetic events may omit a parseable old URL; the route remains authoritative.
        }
      }
      window.history.replaceState(window.history.state, "", currentHash);
      const acceptedLeave = async (): Promise<boolean> => {
        if (leaveExtension !== undefined && !await leaveExtension) return false;
        if (leavePartner !== undefined && !await leavePartner) return false;
        if (requestAbort.signal.aborted) return false;
        return leave === undefined || await requestWorkspaceDocumentLeave({ ...leave, signal: requestAbort.signal });
      };
      void acceptedLeave().then((accepted) => {
        if (!accepted || navigationRequestRef.current !== requestId || requestAbort.signal.aborted) {
          if (navigationRequestRef.current === requestId) navigationAbortRef.current = undefined;
          return;
        }
        navigationHashHandoffRef.current = {
          targetHash: requestedHash,
          rollbackHash: currentHash,
          requestId,
          signal: requestAbort.signal,
          isCurrent: () => true
        };
        window.location.hash = requestedHash;
      });
    };
    window.addEventListener("hashchange", onHashChange);
    return () => {
      cancelled = true;
      appearanceSyncLive = false;
      appShortcutSyncLive = false;
      sessionNotificationSyncLive = false;
      localeSyncLive = false;
      conversationSyncLive = false;
      closeAppearancePreferenceSync();
      stopSetupAppearance?.();
      closeAppShortcutPreferenceSync();
      closeSessionNotificationPreferenceSync();
      closeLocalePreferenceSync();
      closeConversationPreferenceSync();
      if (appearancePreferenceSyncOwnerRef.current === appearanceSyncOwner) appearancePreferenceSyncOwnerRef.current += 1;
      if (appShortcutPreferenceSyncOwnerRef.current === appShortcutSyncOwner) appShortcutPreferenceSyncOwnerRef.current += 1;
      if (sessionNotificationPreferenceSyncOwnerRef.current === sessionNotificationSyncOwner) {
        sessionNotificationPreferenceSyncOwnerRef.current += 1;
      }
      if (localePreferenceSyncOwnerRef.current === localeSyncOwner) localePreferenceSyncOwnerRef.current += 1;
      if (conversationPreferenceSyncOwnerRef.current === conversationSyncOwner) {
        conversationPreferenceSyncOwnerRef.current += 1;
      }
      gatewayGenerationRef.current += 1;
      machineRouteHandoffRef.current = undefined;
      machineRefreshGenerationRef.current += 1;
      discoveryGenerationRef.current += 1;
      discoveryAbortRef.current?.abort();
      navigationAbortRef.current?.abort();
      navigationAbortRef.current = undefined;
      navigationHashHandoffRef.current = undefined;
      window.removeEventListener("hashchange", onHashChange);
      gatewayRef.current?.disconnect();
      for (const binding of remoteMachineGatewaysRef.current.values()) {
        if (binding.retryTimer !== undefined) window.clearTimeout(binding.retryTimer);
        if (binding.activityTimer !== undefined) window.clearTimeout(binding.activityTimer);
        binding.stopDeletions?.();
        binding.gateway?.disconnect();
      }
      remoteMachineGatewaysRef.current.clear();
    };
  }, [
    enqueueAppearancePreferenceRefresh,
    enqueueAppShortcutPreferenceRefresh,
    enqueueLocalePreferenceRefresh,
    enqueueConversationPreferenceRefresh,
    enqueueSessionNotificationPreferenceRefresh
  ]);

  const windowTheme = state.ready ? state.preferences.theme : window.jokoDesktop?.window?.startupTheme ?? state.preferences.theme;
  useEffect(() => {
    if (pane) return;
    applyTheme(windowTheme);
    if (windowTheme !== "system") return;
    const colorScheme = matchMedia("(prefers-color-scheme: dark)");
    const syncSystemThemeColor = (): void => applyTheme("system");
    colorScheme.addEventListener("change", syncSystemThemeColor);
    return () => colorScheme.removeEventListener("change", syncSystemThemeColor);
  }, [windowTheme]);

  useEffect(() => {
    if (pane) return;
    document.documentElement.lang = state.effectiveLocale;
  }, [state.effectiveLocale]);

  useEffect(() => {
    if (pane) return;
    applyAppearanceTypography(state.preferences, [document.documentElement, document.body]);
    document.documentElement.dataset.chatLayout = state.preferences.chatLayout;
  }, [state.preferences.chatLayout, state.preferences.chatWidthPercent, state.preferences.codeFamily, state.preferences.codeSize, state.preferences.terminalFamily, state.preferences.terminalSize,
    state.preferences.uiFamily, state.preferences.uiSize, state.preferences.typography]);

  useEffect(() => {
    if (pane) return;
    if (!state.ready) return;
    applyWindowZoom(state.preferences.windowZoom);
  }, [state.preferences.windowZoom, state.ready, windowZoomApplicationRevision]);

  const commitPreferenceMutation = useCallback(async (
    mutation: UiPreferencesMutation,
    reconcileDurableShortcutsOnFailure = false,
    touchedAppearance?: readonly string[]
  ): Promise<void> => {
    const previous = preferencesRef.current;
    const next = mutation(previous);
    preferencesRef.current = next;
    setState((current) => withControllerPreferences(current, next, systemLocale));
    try {
      await requireLocal(localRef.current).mutatePreferences(mutation, touchedAppearance);
    } catch (error) {
      // The local queue prevents a newer mutation from starting before this
      // rollback. The identity check still avoids replacing unrelated state
      // if the controller itself was retired while persistence was pending.
      if (preferencesRef.current === next) {
        preferencesRef.current = previous;
        setState((current) => current.preferences === next
          ? withControllerPreferences(current, previous, systemLocale)
          : current);
      }
      // A stale renderer can lose an authoritative shortcut conflict race.
      // Reconcile only that nested value; unrelated preferences intentionally
      // keep their renderer-local projection until their owning sync path runs.
      if (reconcileDurableShortcutsOnFailure && preferencesRef.current === previous) {
        try {
          const durable = (await requireLocal(localRef.current).readPreferences()) ?? DEFAULT_UI_PREFERENCES;
          if (preferencesRef.current === previous) {
            const reconciled = {
              ...previous,
              appShortcutOverrides: durable.appShortcutOverrides
            };
            preferencesRef.current = reconciled;
            setState((current) => current.preferences === previous
              ? withControllerPreferences(current, reconciled, systemLocale)
              : current);
          }
        } catch {
          // Preserve the original write rejection; the optimistic value has
          // already been removed even when the authority cannot be reread.
        }
      }
      throw error;
    }
  }, [systemLocale]);

  const mutatePreferences = useCallback((
    mutation: UiPreferencesMutation,
    reconcileDurableShortcutsOnFailure = false,
    touchedAppearance?: readonly string[]
  ): Promise<void> => {
    // Renderer-local intent is serialized as well as the IndexedDB transaction.
    // If an older write fails, its rollback therefore happens before a newer
    // mutation samples local state; the newer success cannot retain a phantom
    // value that never reached durable storage.
    return enqueuePreferenceOperation(() => commitPreferenceMutation(mutation, reconcileDurableShortcutsOnFailure, touchedAppearance));
  }, [commitPreferenceMutation, enqueuePreferenceOperation]);

  const updatePreferences = useCallback(async (patch: Partial<UiPreferences>): Promise<void> => {
    const replaced: FontRole[] = [];
    if ("uiFamily" in patch) replaced.push("uiFont");
    if ("codeFamily" in patch) replaced.push("codeFont");
    await mutatePreferences(current => ({ ...current, ...patch,
      typography: withoutPluginFonts(patch.typography ?? current.typography, replaced) }), false, Object.keys(patch));
  }, [mutatePreferences]);
  const setTheme = useCallback((theme: Theme): Promise<void> => {
    const mirrorWindowTheme = window.jokoDesktop?.window?.mirrorTheme;
    if (mirrorWindowTheme === undefined) return updatePreferences({ theme });
    return withDesktopWindowThemeLock(async () => {
      await updatePreferences({ theme });
      await mirrorWindowTheme(theme).catch(() => undefined);
    });
  }, [updatePreferences]);
  const setComposerSendShortcut = useCallback<AppController["setComposerSendShortcut"]>(
    (composerSendShortcut) => updatePreferences({ composerSendShortcut }),
    [updatePreferences]
  );
  const rendererOwner = useRef<{ gateway: OrchestratorGateway; approvals: RendererSettingsApprovals } | undefined>(undefined);
  const startRendererSettings = useCallback((signal: AbortSignal) => {
    const current = gatewayRef.current, local = localRef.current, profile = activeProfileRef.current;
    if (!current || !local || !profile || signal.aborted || connectionStateRef.current !== "connected") return;
    const client = current.rendererSettingsClient?.();
    if (!client) return;
    const generation = gatewayGenerationRef.current;
    const owner = { gateway: current, approvals: new RendererSettingsApprovals() };
    rendererOwner.current = owner;
    const release = () => {
      owner.approvals.clear();
      if (rendererOwner.current === owner) rendererOwner.current = undefined;
    };
    signal.addEventListener("abort", release, { once: true });
    return createRendererSettingsHandler(client, {
      signal, local, approvals: owner.approvals, ownerId: profile.serverId,
      check() {
        if (rendererOwner.current !== owner || connectionStateRef.current !== "connected"
          || gatewayRef.current !== current || gatewayGenerationRef.current !== generation || localRef.current !== local
          || activeProfileRef.current?.id !== profile.id || activeProfileRef.current.serverId !== profile.serverId) {
          throw new Error("The current application connection changed.");
        }
      },
      mutate: (themeChanged, apply) => themeChanged && window.jokoDesktop?.window?.mirrorTheme
        ? withDesktopWindowThemeLock(() => enqueuePreferenceOperation(apply)) : enqueuePreferenceOperation(apply),
      async publish(settings, themeChanged) {
        preferencesRef.current = settings;
        setState(previous => withControllerPreferences(previous, settings, systemLocale));
        if (themeChanged) await window.jokoDesktop?.window?.mirrorTheme?.(settings.theme).catch(() => undefined);
      }
    });
  }, [enqueuePreferenceOperation, systemLocale]);
  usePluginFonts(state, pane ? undefined : localRef.current, mutatePreferences);
  const pendingPluginAppearance = useRef(0);
  const runPluginAppearance = useCallback<PluginAppearanceRequest>((surface, command, authorize, current, signal) => {
    const local = localRef.current;
    const gateway = gatewayRef.current;
    const generation = gatewayGenerationRef.current;
    const profile = activeProfileRef.current;
    if (!local || !gateway || !profile) return Promise.resolve({ ok: false, errorCode: "UNAVAILABLE" });
    if (pendingPluginAppearance.current >= 2) return Promise.resolve({ ok: false, errorCode: "BUSY" });
    pendingPluginAppearance.current++;
    const until = performance.now() + 15_000;
    return enqueuePreferenceOperation(() => executePluginAppearance(local, settings => {
      if (localRef.current !== local) return;
      preferencesRef.current = settings;
      setState(previous => withControllerPreferences(previous, settings, systemLocale));
    }, surface.appearanceFields ?? [], command, authorize, () => localRef.current === local && gatewayRef.current === gateway
      && gatewayGenerationRef.current === generation && connectionStateRef.current === "connected"
      && performance.now() < until && current(), profile.managedLocal === true, {
      source: pluginAppearanceSource(profile, surface.extensionId, surface.owner),
      read: (role, reference) => gateway.readExtensionAppearanceResource(surface.id, role, reference,
        AbortSignal.any([signal, AbortSignal.timeout(Math.max(0, Math.ceil(until - performance.now())))]))
    }))
      .finally(() => { pendingPluginAppearance.current--; });
  }, [enqueuePreferenceOperation, systemLocale]);
  const setUiFamily = useCallback<AppController["setUiFamily"]>(
    (uiFamily) => updatePreferences({ uiFamily: normalizeFontFamily(uiFamily) }),
    [updatePreferences]
  );
  const setCodeFamily = useCallback<AppController["setCodeFamily"]>(
    (codeFamily) => updatePreferences({ codeFamily: normalizeFontFamily(codeFamily) }),
    [updatePreferences]
  );
  const setTerminalFamily = useCallback<AppController["setTerminalFamily"]>(
    (terminalFamily) => updatePreferences({ terminalFamily: normalizeFontFamily(terminalFamily) }),
    [updatePreferences]
  );
  const setUiSize = useCallback<AppController["setUiSize"]>(
    (uiSize) => updatePreferences({ uiSize: clampUiSize(uiSize) }),
    [updatePreferences]
  );
  const setCodeSize = useCallback<AppController["setCodeSize"]>(
    (codeSize) => updatePreferences({ codeSize: clampCodeSize(codeSize) }),
    [updatePreferences]
  );
  const setTerminalSize = useCallback<AppController["setTerminalSize"]>(
    (terminalSize) => updatePreferences({ terminalSize: terminalSize === null ? null : clampCodeSize(terminalSize) }),
    [updatePreferences]
  );
  const setSessionNotificationsEnabled = useCallback<AppController["setSessionNotificationsEnabled"]>(
    (sessionNotificationsEnabled) => updatePreferences({ sessionNotificationsEnabled }),
    [updatePreferences]
  );
  const setLocale = useCallback<AppController["setLocale"]>(
    (locale) => updatePreferences({ locale }),
    [updatePreferences]
  );
  const changeWindowZoom = useCallback<AppController["changeWindowZoom"]>((intent) => {
    const owner = appearancePreferenceSyncOwnerRef.current;
    return enqueuePreferenceOperation(async () => {
      const durable = await requireLocal(localRef.current).mutatePreferences((current) => ({
        ...current,
        windowZoom: windowZoomAfterIntent(current.windowZoom, intent)
      }), ["windowZoom"]);
      const confirmedZoom = durable.windowZoom;
      if (appearancePreferenceSyncOwnerRef.current === owner) {
        if (preferencesRef.current.windowZoom !== confirmedZoom) {
          preferencesRef.current = { ...preferencesRef.current, windowZoom: confirmedZoom };
          setState((current) => current.preferences.windowZoom === confirmedZoom
            ? current
            : { ...current, preferences: { ...current.preferences, windowZoom: confirmedZoom } });
        }
        // A different renderer can already have changed the shared native zoom
        // while this renderer still projects the confirmed value. Treat every
        // successful command as a physical application occurrence so React
        // batching cannot erase an equal-value reset.
        setWindowZoomApplicationRevision((revision) => revision + 1);
      }
      return confirmedZoom;
    });
  }, [enqueuePreferenceOperation]);

  const setMachineSelection = useCallback(async (selection: MachineSelection): Promise<void> => {
    await updatePreferences({ machineSelection: normalizeMachineSelection(selection) });
  }, [updatePreferences]);

  const commitAutomaticConnectionChoice = useCallback(async (
    profile: ConnectionProfile,
    automatic: boolean | undefined,
    gatewayGeneration: number,
    preferenceIntent: number | undefined
  ): Promise<void> => {
    if (automatic === undefined || preferenceIntent === undefined) return;
    const stillCurrent = (): boolean => automaticConnectionCommitCurrent({
      expectedGatewayGeneration: gatewayGeneration,
      currentGatewayGeneration: gatewayGenerationRef.current,
      expectedPreferenceIntent: preferenceIntent,
      currentPreferenceIntent: automaticPreferenceIntentRef.current,
      expectedProfileId: profile.id,
      activeProfileId: activeProfileRef.current?.id,
      connectionState: connectionStateRef.current
    });
    if (!stillCurrent()) return;
    if (automatic && !await automaticConnectionPersistenceAvailable()) {
      if (stillCurrent()) setState((current) => ({
        ...current,
        automaticConnectionAvailable: false,
        error: "Automatic entry requires encrypted persistent credential storage."
      }));
      return;
    }
    if (!stillCurrent()) return;
    try {
      await updatePreferences({
        automaticConnectionTarget: automatic ? automaticConnectionTargetForProfile(profile) : undefined
      });
    } catch (error) {
      setState((current) => ({ ...current, error: messageOf(error) }));
    }
  }, [updatePreferences]);

  const beginGatewayTransition = useCallback((): number => {
    explicitDisconnectRef.current = false;
    discoveryGenerationRef.current += 1;
    discoveryAbortRef.current?.abort();
    discoveryAbortRef.current = undefined;
    const generation = ++gatewayGenerationRef.current;
    const previous = gatewayRef.current;
    gatewayRef.current = undefined;
    previous?.disconnect();
    latestExtensionEditorEffectRef.current.clear();
    extensionTitleSessionRef.current = undefined;
    document.title = "Joko";
    setState((current) => ({
      ...clearTransientExtensionUiState(current),
      discoveryState: "idle",
      discoveryError: undefined,
      connectionGeneration: generation
    }));
    return generation;
  }, []);

  const bindGateway = useCallback((profile: ConnectionProfile, authKey: string, generation: number): OrchestratorGateway => {
    const gateway = createOrchestratorGateway(profile, authKey, {
      onState: (connectionState, statusMessage) => {
        if (gatewayGenerationRef.current !== generation) return;
        connectionStateRef.current = connectionState;
        setState((current) => ({
          ...current,
          connectionState,
          ...(connectionState === "connected" ? { statusMessage: undefined, error: undefined } : statusMessage === undefined ? {} : { statusMessage })
        }));
      },
      onSnapshot: (snapshot, authoritative) => {
        if (gatewayGenerationRef.current !== generation) return;
        snapshotRef.current = snapshot;
        if (authoritative) setOwnerSnapshotLoad(value => value + 1);
        const cache = machineCacheFromSnapshot(profile, snapshot);
        setState((current) => ({
          ...current,
          snapshot,
          machineCaches: upsertMachineCache(current.machineCaches, cache),
          machinePresenceByProfile: { ...current.machinePresenceByProfile, [profile.id]: "current" }
        }));
        void requireLocal(localRef.current).saveMachineCache(cache).catch(() => undefined);
      },
      onError: (error) => {
        if (gatewayGenerationRef.current !== generation) return;
        setState((current) => ({
          ...current,
          error: error.message,
          connectionState: error.offline ? "offline" : current.connectionState,
          ...(error.offline ? { machinePresenceByProfile: { ...current.machinePresenceByProfile, [profile.id]: "offline" as const } } : {})
        }));
      },
      onAuthenticationInvalidated: async (error) => {
        if (gatewayGenerationRef.current !== generation) return;
        partnerDirectoryRef.current?.invalidate(profile.id);
        const managedLocal = profile.managedLocal === true;
        const trustFailed = isEndpointTrustError(error);
        if (trustFailed) {
          explicitDisconnectRef.current = true;
          machineFailureBackoffRef.current.set(profile.id, { failures: 0, retryAt: Infinity, profileKey: remoteMachineProfileKey(profile) });
        }
        // Desktop owns managed-local bearer diagnosis and retirement. Keep it
        // available so the main process can prove an explicit server logout;
        // generic saved connections remain renderer-owned and are forgotten.
        const local = requireLocal(localRef.current);
        if (!trustFailed && shouldDeleteInvalidatedConnectionCredential(profile)) {
          await local.deleteAuthKey(profile.id);
        } else if ((await local.listMachineCaches()).some(cache => cache.profileId === profile.id)) {
          if (gatewayGenerationRef.current !== generation) return;
          await local.deleteMachineCache(profile.id, profile);
        }
        if (gatewayGenerationRef.current !== generation) return;
        if (automaticConnectionTargetMatchesProfile(preferencesRef.current.automaticConnectionTarget, profile.id, [profile])) {
          automaticPreferenceIntentRef.current += 1;
          await updatePreferences({ automaticConnectionTarget: undefined }).catch(() => undefined);
          if (gatewayGenerationRef.current !== generation) return;
        }
        gatewayGenerationRef.current += 1;
        gatewayRef.current = undefined;
        activeProfileRef.current = managedLocal ? profile : undefined;
        connectionStateRef.current = "disconnected";
        setState((current) => ({
          ...current,
          ...(managedLocal
            ? {
              activeProfile: profile,
              managedOrchestratorStatus: managedRecoveryStatus(trustFailed ? "identityConflict" : "credentialRejected")
            }
            : { activeProfile: undefined }),
          connectionState: "disconnected",
          snapshot: emptySnapshot(),
          machineCaches: current.machineCaches.filter(cache => cache.profileId !== profile.id),
          statusMessage: undefined,
          error: error.message
        }));
      },
      onExtensionUiEffect: (effect) => {
        if (gatewayGenerationRef.current !== generation) return;
        const effectScope = `${profile.id}\u0000${effect.eventId}`;
        if (!rememberExtensionUiEffect(extensionUiEffectLedgerRef.current, effectScope)) return;
        const editorScope = `${profile.id}\u0000${effect.sessionId}`;
        if (effect.kind === "editorText") latestExtensionEditorEffectRef.current.set(editorScope, effect.eventId);
        const activeSessionId = extensionUiRouteSessionId(routeRef.current);
        if (effect.kind === "title" && activeSessionId === effect.sessionId) {
          extensionTitleSessionRef.current = effect.sessionId;
        }
        applyExtensionUiEffect(effect, localRef.current, setState, {
          serverId: profile.serverId,
          profileId: profile.id,
          activeSessionId,
          draftSurface: () => sessionDraftSurface(profile.id, effect.sessionId, () => gatewayGenerationRef.current === generation,
            undefined, verifiedPartnerWindowSession(partnerWindowOwnerRef.current, activeProfileRef.current, routeRef.current)),
          isCurrent: () => gatewayGenerationRef.current === generation,
          isLatestEditorEffect: () => latestExtensionEditorEffectRef.current.get(editorScope) === effect.eventId
        });
      },
      onVisionBridgeUiEffect: (effect) => {
        if (gatewayGenerationRef.current !== generation) return;
        visionBridgeToastStore.apply(effect);
      }
    });
    gatewayRef.current = gateway;
    return gateway;
  }, [updatePreferences]);

  const beginConnectionLeave = useCallback(() => {
    connectionLeaveRef.current?.abort();
    const abort = new AbortController(); connectionLeaveRef.current = abort;
    const generation = gatewayGenerationRef.current, profile = activeProfileRef.current;
    const hash = appRouteHash(routeRef.current), revision = navigationRevisionRef.current;
    const current = () => connectionLeaveRef.current === abort && !abort.signal.aborted && gatewayGenerationRef.current === generation
      && activeProfileRef.current === profile && appRouteHash(routeRef.current) === hash && navigationRevisionRef.current === revision;
    return { current, finish: () => { if (connectionLeaveRef.current === abort) connectionLeaveRef.current = undefined; },
      confirm: async () => {
        try {
          const catalog = requestCatalogNavigationLeave(abort.signal);
          if (catalog !== undefined && !await catalog || !current()) return false;
          const partner = requestPartnerNavigationLeave(abort.signal);
          if (partner !== undefined && !await partner || !current()) return false;
          return await requestWorkspaceDocumentLeave({ reason: "route-change", signal: abort.signal }) && current();
        } catch { return false; }
      } };
  }, []);
  useEffect(() => {
    if (pane) return;
    const retire = () => { connectionLeaveRef.current?.abort(); entryAttemptRef.current?.abort(); };
    window.addEventListener("pagehide", retire);
    return () => { retire(); window.removeEventListener("pagehide", retire); };
  }, []);

  const projectEntries = useCallback((profile: ConnectionProfile, saved: SavedConnectionEntries, notice?: string) => {
    setState(current => ({ ...current, connectionEntries: { profileId: profile.id,
      entries: connectionEntryViews(saved, profile, webEntrySupported), returnToPreferred: saved.returnToPreferred,
      ...(notice ? { notice } : {}) } }));
  }, []);
  const refreshConnectionEntries = useCallback(async (profileId: string): Promise<void> => requireLocal(localRef.current).withConnectionEntryLock(profileId, async () => {
    const profile = activeProfileRef.current?.id === profileId ? activeProfileRef.current : profilesRef.current.find(p => p.id === profileId);
    if (!profile?.endpointPublicKey) return;
    const local = requireLocal(localRef.current), owner = webEntryOwner(profile), generation = gatewayGenerationRef.current;
    let saved = await local.readConnectionEntries(profile);
    if (!saved) { await local.loadEndpointTransport(profile); saved = initialConnectionEntries(owner, profile); }
    if (activeProfileRef.current?.id === profile.id && connectionStateRef.current === 'connected') {
      const active = activeConnectionEntry(saved, profile);
      if (!active) throw new Error('The current entrance is absent from the saved node directory.');
      const authKey = await local.readAuthKey(profile);
      if (!authKey) throw new Error('The saved authorization is unavailable.');
      const response = await readConnectionEntryDirectory(owner, active, authKey, AbortSignal.timeout(10_000));
      if (gatewayGenerationRef.current !== generation) return;
      saved = mergeConnectionEntryDirectory(saved, owner, response);
      await local.writeConnectionEntries(profile, saved);
      for (const id of entriesNeedingRenewal(saved, webEntrySupported)) {
        saved = await prepareEntryAndSave(owner, saved, id, active, authKey, { read: () => local.readConnectionEntries(profile), write: async value => {
          if (gatewayGenerationRef.current !== generation) throw new Error('The node connection changed.');
          await local.writeConnectionEntries(profile, value);
        } }, AbortSignal.timeout(25_000), { renew: true });
      }
    }
    if (gatewayGenerationRef.current === generation) projectEntries(profile, saved);
  }), [projectEntries]);

  const adoptConnectionUnlocked = useCallback(async (profile: ConnectionProfile, options: ConnectionSelectionOptions | undefined, entryAttempt: AbortController, returnToPreferred: boolean): Promise<boolean> => {
    if (entryAttempt.signal.aborted || forgottenProfilesRef.current.has(profile.id)) return false;
    startupManagedLocalAutoPendingRef.current = false;
    const originalGeneration = gatewayGenerationRef.current;
    const local = requireLocal(localRef.current);
    let savedEntries = profile.endpointPublicKey ? await local.readConnectionEntries?.(profile) : undefined;
    if (returnToPreferred && (!savedEntries?.returnToPreferred || savedEntries.preferredId !== options?.entryId
      || activeProfileRef.current !== profile || connectionStateRef.current !== 'connected')) return false;
    const resolved = savedEntries ? await resolvePreparedConnection(webEntryOwner(profile), savedEntries,
      () => local.readAuthKey(profile), webEntrySupported, entryAttempt.signal, options?.entryId, async next => {
        entryAttempt.signal.throwIfAborted(); if (gatewayGenerationRef.current !== originalGeneration) throw new Error('The node connection changed.');
        await local.writeConnectionEntries(profile, next); savedEntries = next;
      }) : undefined;
    if (entryAttemptRef.current !== entryAttempt || entryAttempt.signal.aborted || gatewayGenerationRef.current !== originalGeneration) return false;
    if (resolved) activateConnectionEntry(webEntryOwner(profile), resolved.entry);
    const automaticPreferenceIntent = options?.automatic === undefined ? undefined : ++automaticPreferenceIntentRef.current;
    const generation = beginGatewayTransition();
    let safeProfile = resolved ? { ...profile, entryId: resolved.entry.id, origin: resolved.entry.origin, transportKind: resolved.entry.kind } : profile;
    let managedRecoveryReason: Extract<JokoDesktopManagedOrchestratorStatus, { readonly state: "recoveryRequired" }>["reason"] | undefined;
    activeProfileRef.current = safeProfile;
    connectionStateRef.current = "connecting";
    setState((current) => ({ ...current, activeProfile: safeProfile, connectionState: "connecting", error: undefined }));
    try {
      try {
        const normalizedOrigin = normalizeOrchestratorOrigin(safeProfile.origin);
        safeProfile = { ...safeProfile, origin: normalizedOrigin };
      } catch (error) {
        if (profile.managedLocal === true) managedRecoveryReason = "identityConflict";
        throw error;
      }
      activeProfileRef.current = safeProfile;
      if (!resolved) await requireLocal(localRef.current).loadEndpointTransport(safeProfile);
      rememberEndpointTrust(safeProfile);
      setState((current) => ({ ...current, activeProfile: safeProfile }));
      // Validate the transport boundary before decrypting a persisted bearer
      // credential. A tampered profile must never redirect an Auth Key to
      // public plain HTTP.
      // Reconnecting a saved node verifies the selected transport, including address-and-code profiles.
      const transportKind = safeProfile.transportKind ?? "https";
      const verifyIdentity = (deadline: AbortSignal) => probeOrchestratorOrigin(safeProfile.origin, AbortSignal.any([entryAttempt.signal, deadline]));
      const deadlineMs = endpointIdentityTimeoutMs(transportKind);
      const initialDeadline = AbortSignal.timeout(deadlineMs);
      const identity = await verifyIdentity(initialDeadline).catch(error => {
        entryAttempt.signal.throwIfAborted();
        // A restarted direct node can miss the first anonymous probe. Retry
        // only its own timeout, while this connection attempt still owns it.
        if (resolved !== undefined || transportKind !== "https" || gatewayGenerationRef.current !== generation
          || !initialDeadline.aborted || isEndpointTrustError(error)
          || (error !== initialDeadline.reason && ConnectError.from(error).code !== Code.Canceled)) throw error;
        return verifyIdentity(AbortSignal.timeout(deadlineMs));
      });
      entryAttempt.signal.throwIfAborted();
      if (gatewayGenerationRef.current !== generation) return false;
      if (safeProfile.serverId !== identity.serverId) {
        if (safeProfile.managedLocal === true) managedRecoveryReason = "identityConflict";
        throw new MachineIdentityError("This address now belongs to a different Joko node. Pair it again before sending a saved credential.");
      }
      const verifiedProfile: ConnectionProfile = {
        ...safeProfile,
        serverId: identity.serverId
      };
      const authKey = resolved?.authKey ?? await requireLocal(localRef.current).readAuthKey(profile);
      if (gatewayGenerationRef.current !== generation) return false;
      if (authKey === undefined) {
        if (safeProfile.managedLocal === true) managedRecoveryReason = "credentialUnavailable";
        throw new Error("The saved connection secret is unavailable. Pair this device again.");
      }
      const bound = bindGateway(verifiedProfile, authKey, generation);
      await bound.connect();
      entryAttempt.signal.throwIfAborted();
      if (gatewayGenerationRef.current !== generation) bound.disconnect();
      else {
        const connectedProfile = { ...verifiedProfile, lastConnectedAt: Date.now() };
        if (savedEntries) {
          const next = options?.entryId ? { ...savedEntries, preferredId: options.entryId,
            backupIds: savedEntries.backupIds.filter(id => id !== options.entryId) } : savedEntries;
          await local.writeConnectionEntries(connectedProfile, next);
          projectEntries(connectedProfile, next, resolved?.entry.id !== next.preferredId ? 'The preferred entrance is unavailable. Using a prepared backup; your preference is unchanged.' : undefined);
        }
        machineFailureBackoffRef.current.delete(profile.id);
        await requireLocal(localRef.current).saveProfile(connectedProfile, authKey);
        entryAttempt.signal.throwIfAborted();
        if (gatewayGenerationRef.current !== generation) {
          bound.disconnect();
          return false;
        }
        activeProfileRef.current = connectedProfile;
        entryLastSwitchRef.current = Date.now();
        setState((current) => ({
          ...current,
          setupEntryGeneration: options?.fromConnectionPage && profile.lastConnectedAt === undefined ? generation : undefined,
          activeProfile: connectedProfile,
          profiles: [...current.profiles.filter((candidate) => candidate.id !== connectedProfile.id), connectedProfile]
        }));
        await commitAutomaticConnectionChoice(connectedProfile, options?.automatic, generation, automaticPreferenceIntent);
        void refreshConnectionEntries(connectedProfile.id).catch(error => {
          if (gatewayGenerationRef.current === generation) setState(current => ({ ...current, error: messageOf(error) }));
        });
      }
    } catch (error) {
      if (gatewayGenerationRef.current === generation) {
        gatewayGenerationRef.current += 1;
        const bound = gatewayRef.current;
        gatewayRef.current = undefined;
        bound?.disconnect();
        setState((current) => safeProfile.managedLocal === true ? {
          ...current,
          activeProfile: undefined,
          connectionState: "disconnected",
          managedOrchestratorStatus: managedRecoveryReason === undefined
            ? { state: "retryableError", reason: "serviceUnavailable" }
            : managedRecoveryStatus(managedRecoveryReason),
          snapshot: emptySnapshot(),
          statusMessage: undefined,
          error: messageOf(error)
        } : {
          ...current,
          activeProfile: undefined,
          connectionState: "disconnected",
          snapshot: emptySnapshot(),
          statusMessage: undefined,
          error: messageOf(error)
        });
        activeProfileRef.current = undefined;
        connectionStateRef.current = "disconnected";
      }
      throw error;
    }
    return gatewayGenerationRef.current === generation && (connectionStateRef.current as GatewayConnectionState) === "connected";
  }, [beginGatewayTransition, bindGateway, commitAutomaticConnectionChoice, projectEntries, refreshConnectionEntries]);
  const adoptConnection = useCallback(async (profile: ConnectionProfile, options?: ConnectionSelectionOptions, returnToPreferred = false): Promise<boolean> => {
    entryAttemptRef.current?.abort();
    const attempt = new AbortController(); entryAttemptRef.current = attempt;
    const local = requireLocal(localRef.current);
    try { return await (local.withConnectionEntryLock ? local.withConnectionEntryLock(profile.id, () => adoptConnectionUnlocked(profile, options, attempt, returnToPreferred))
      : adoptConnectionUnlocked(profile, options, attempt, returnToPreferred)); }
    catch (error) {
      if (attempt.signal.aborted) return false;
      let failure = error;
      if (entryAttemptRef.current === attempt && !gatewayRef.current && isUnauthenticatedError(error)) {
        partnerDirectoryRef.current?.invalidate(profile.id);
        if (shouldDeleteInvalidatedConnectionCredential(profile)) {
          try { await local.deleteAuthKey(profile.id); }
          catch (cleanup) { failure = new Error(`${messageOf(error)} ${messageOf(cleanup)}`); }
        }
        if (entryAttemptRef.current === attempt && !attempt.signal.aborted
          && automaticConnectionTargetMatchesProfile(preferencesRef.current.automaticConnectionTarget, profile.id, [profile])) {
          automaticPreferenceIntentRef.current += 1;
          await updatePreferences({ automaticConnectionTarget: undefined }).catch(() => undefined);
        }
      }
      // Startup projects a connecting screen before entrance/authorization
      // preflight. Failure there precedes the gateway transition's own catch.
      // Retain a healthy gateway when a manually selected candidate fails.
      if (entryAttemptRef.current === attempt && !gatewayRef.current) {
        const denied = isUnauthenticatedError(error) || isEndpointTrustError(error) || error instanceof MachineIdentityError
          || ConnectError.from(error).code === Code.PermissionDenied;
        if (denied && (await local.listMachineCaches()).some(cache => cache.profileId === profile.id)) {
          if (entryAttemptRef.current !== attempt || attempt.signal.aborted) return false;
          await local.deleteMachineCache(profile.id, profile);
        }
        const offline = !denied && !machineCacheAuthorityRef.current.get(profile.id)?.revoked && offlineConnectionFailure(error);
        const caches = offline ? await local.listMachineCaches().catch(() => []) : [];
        if (entryAttemptRef.current !== attempt || attempt.signal.aborted || gatewayRef.current || forgottenProfilesRef.current.has(profile.id)) return false;
        const cached = cachedInboxForProfile(profile, caches);
        activeProfileRef.current = cached ? profile : undefined;
        connectionStateRef.current = cached ? "offline" : "disconnected";
        setState(current => ({ ...current, activeProfile: cached ? profile : undefined,
          connectionState: cached ? "offline" : "disconnected", snapshot: emptySnapshot(), statusMessage: undefined, error: messageOf(failure),
          ...(cached ? { machineCaches: upsertMachineCache(current.machineCaches, cached),
            machinePresenceByProfile: { ...current.machinePresenceByProfile, [profile.id]: "offline" } } : {}),
          ...(denied ? { machineCaches: current.machineCaches.filter(cache => cache.profileId !== profile.id) } : {})
        }));
      }
      const saved = await local.readConnectionEntries?.(profile);
      if (saved && entryAttemptRef.current === attempt && !forgottenProfilesRef.current.has(profile.id)) projectEntries(activeProfileRef.current?.id === profile.id ? activeProfileRef.current : profile, saved);
      throw failure;
    }
    finally { if (entryAttemptRef.current === attempt) entryAttemptRef.current = undefined; }
  }, [adoptConnectionUnlocked, projectEntries, updatePreferences]);
  const connectProfile = useCallback(async (profile: ConnectionProfile, options?: ConnectionSelectionOptions, callerIsCurrent: () => boolean = () => true): Promise<boolean> => {
    if (partnerApplicationWindowIdentity(window.location) !== undefined) {
      const owner = partnerWindowOwnerRef.current;
      if (owner === undefined || !partnerWindowMatchesProfile(owner, profile)) return false;
    }
    const leave = beginConnectionLeave();
    try {
      if (!await leave.confirm() || !leave.current() || !callerIsCurrent()) return false;
      return await adoptConnection(profile, options);
    } finally { leave.finish(); }
  }, [adoptConnection, beginConnectionLeave]);
  const connect = useCallback(async (profile: ConnectionProfile, options?: ConnectionSelectionOptions): Promise<void> => {
    const intent = ++machineSwitchIntentRef.current;
    await connectProfile(profile, options, () => machineSwitchIntentRef.current === intent);
  }, [connectProfile]);

  const prepareConnectionEntry = useCallback((profileId: string, entryId: string): Promise<void> => requireLocal(localRef.current).withConnectionEntryLock(profileId, async () => {
    const profile = activeProfileRef.current;
    if (!profile?.endpointPublicKey || profile.id !== profileId || connectionStateRef.current !== 'connected') throw new Error('Connect to this node before preparing another entrance.');
    const generation = gatewayGenerationRef.current, local = requireLocal(localRef.current), owner = webEntryOwner(profile);
    const saved = await local.readConnectionEntries(profile);
    if (!saved) throw new Error('Refresh the entrance directory first.');
    const active = activeConnectionEntry(saved, profile);
    const candidate = saved.entries.find(e => e.id === entryId);
    if (!active || !candidate || !webEntrySupported(candidate.kind)) throw new Error('This entrance is unsupported on this client.');
    const auth = await local.readAuthKey(profile);
    if (!auth) throw new Error('The saved authorization is unavailable.');
    const current = () => { if (gatewayGenerationRef.current !== generation || activeProfileRef.current?.id !== profileId) throw new Error('The node connection changed.'); };
    current();
    const next = await prepareEntryAndSave(owner, saved, entryId, active, auth, {
      read: () => local.readConnectionEntries(profile), write: async value => { current(); await local.writeConnectionEntries(profile, value); current(); }
    }, AbortSignal.timeout(25_000));
    current(); projectEntries(profile, next);
  }), [projectEntries]);
  const setConnectionEntryPolicy = useCallback(async (profileId: string, backupIds: readonly string[], returnToPreferred: boolean): Promise<void> => {
    entryAttemptRef.current?.abort();
    return requireLocal(localRef.current).withConnectionEntryLock(profileId, async () => {
    const profile = profilesRef.current.find(p => p.id === profileId);
    if (!profile?.endpointPublicKey) throw new Error('The pinned node is no longer saved.');
    const local = requireLocal(localRef.current), saved = await local.readConnectionEntries(profile);
    if (!saved) throw new Error('Load the entrance directory first.');
    if (backupIds.some(id => !saved.entries.some(e => e.id === id && e.prepared && webEntrySupported(e.kind)))) throw new Error('Prepare each backup before permitting automatic use.');
    const next = { ...saved, backupIds, returnToPreferred };
    await local.writeConnectionEntries(profile, next);
    projectEntries(activeProfileRef.current?.id === profileId ? activeProfileRef.current : profile, next);
    });
  }, [projectEntries]);
  const selectConnectionEntry = useCallback(async (profileId: string, entryId: string): Promise<void> => {
    const profile = profilesRef.current.find(p => p.id === profileId);
    if (!profile) throw new Error('The node is no longer saved.');
    await connect(profile, { entryId });
  }, [connect]);
  const connectSavedInvitation = useCallback(async (link: string, automatic?: boolean, selectedEntryId?: string): Promise<void> => {
    const invitation = parseDeviceInvitation(link);
    const profile = profilesRef.current.find(p => p.serverId === invitation.serverId && p.endpointPublicKey === invitation.endpointPublicKey);
    if (!profile || invitation.expiresAt <= Date.now()) throw new Error('This invitation does not match a saved, verified node.');
    const intent = ++machineSwitchIntentRef.current;
    entryAttemptRef.current?.abort();
    const attempt = new AbortController(); entryAttemptRef.current = attempt;
    const signal = AbortSignal.any([attempt.signal, AbortSignal.timeout(30_000)]);
    const current = () => { signal.throwIfAborted(); if (machineSwitchIntentRef.current !== intent || forgottenProfilesRef.current.has(profile.id)) throw new Error('The selected node changed.'); };
    const local = requireLocal(localRef.current);
    try {
    const entryId = await local.withConnectionEntryLock(profile.id, async () => {
      current();
      let saved = await local.readConnectionEntries(profile);
      if (!saved) { await local.loadEndpointTransport(profile); saved = initialConnectionEntries(webEntryOwner(profile), profile); }
      const next = acceptInvitedConnectionEntry(webEntryOwner(profile), saved, { ...invitation, transportKind: invitation.endpointTransport?.kind,
        endpointTransport: bindDeviceInvitationTransport(invitation, invitation.transportRequestId ? await local.readDeviceTransportRequest() : undefined) }, randomUuid());
      current();
      await local.writeConnectionEntries(profile, next.saved);
      if (selectedEntryId) {
        const owner = webEntryOwner(profile);
        const bootstrap = await resolvePreparedConnection(owner, next.saved, () => local.readAuthKey(profile), webEntrySupported, signal, next.entryId);
        return (await prepareSelectedConnectionEntry(owner, bootstrap.saved, selectedEntryId, bootstrap.entry, bootstrap.authKey,
          { read: () => local.readConnectionEntries(profile), write: async value => { current(); await local.writeConnectionEntries(profile, value); current(); } }, webEntrySupported, signal)).entryId;
      }
      return next.entryId;
    });
    current();
    await connectProfile(profile, { entryId, automatic }, () => machineSwitchIntentRef.current === intent);
    } finally { if (entryAttemptRef.current === attempt) entryAttemptRef.current = undefined; }
  }, [connectProfile]);

  useEffect(() => {
    if (pane) return;
    if (!state.activeProfile?.endpointPublicKey || state.connectionState !== 'connected') return;
    void refreshConnectionEntries(state.activeProfile.id).catch(() => undefined);
  }, [state.activeProfile?.id, state.connectionState, refreshConnectionEntries]);
  useEffect(() => {
    if (pane) return;
    if (!state.activeProfile?.endpointPublicKey) return;
    let busy = false, stopped = false, stableSince = 0, refreshedAt = Date.now();
    const isForeground = () => document.visibilityState !== 'hidden';
    const check = async () => {
      const profile = activeProfileRef.current;
      if (busy || stopped || entryAttemptRef.current || connectionLeaveRef.current || !profile?.endpointPublicKey || explicitDisconnectRef.current || !isForeground()) return;
      busy = true;
      let probedEntry: SavedConnectionEntries['entries'][number] | undefined;
      try {
        const saved = await requireLocal(localRef.current).readConnectionEntries(profile);
        if (!saved || stopped || activeProfileRef.current !== profile) return;
        if (connectionStateRef.current === 'offline' || connectionStateRef.current === 'reconnecting') {
          stableSince = 0;
          await adoptConnection(profile); return;
        }
        if (connectionStateRef.current !== 'connected') return;
        if (Date.now() - refreshedAt >= 60_000) { refreshedAt = Date.now(); await refreshConnectionEntries(profile.id); }
        const preferred = saved.entries.find(e => e.id === saved.preferredId);
        if (!saved.returnToPreferred || !preferred || entryReadiness(preferred, webEntrySupported) !== 'ready' || preferred.id === activeConnectionEntry(saved, profile)?.id
          || Date.now() - entryLastSwitchRef.current < 60_000) { stableSince = 0; return; }
        probedEntry = preferred;
        await verifyConnectionEntry(webEntryOwner(profile), preferred, AbortSignal.timeout(6_000));
        if (stopped || activeProfileRef.current !== profile || entryAttemptRef.current || connectionLeaveRef.current
          || connectionStateRef.current !== 'connected' || !isForeground()) { stableSince = 0; return; }
        stableSince ||= Date.now();
        if (Date.now() - stableSince >= 30_000 && !await adoptConnection(profile, { entryId: preferred.id }, true)) stableSince = 0;
      } catch (error) {
        stableSince = 0;
        if (!stopped && isEndpointTrustError(error)) {
          try {
            const local = requireLocal(localRef.current);
            await local.withConnectionEntryLock(profile.id, async () => {
              if (!probedEntry || stopped || entryAttemptRef.current || activeProfileRef.current !== profile || forgottenProfilesRef.current.has(profile.id)) return;
              const latest = await local.readConnectionEntries(profile);
              if (!latest || stopped || activeProfileRef.current !== profile || forgottenProfilesRef.current.has(profile.id)
                || !latest.entries.some(entry => JSON.stringify(entry) === JSON.stringify(probedEntry))) return;
              const next = { ...latest, entries: latest.entries.map(entry => entry.id === probedEntry!.id ? { ...entry, verification: 'identity-conflict' as const } : entry) };
              await local.writeConnectionEntries(profile, next);
              if (!stopped && activeProfileRef.current === profile && !forgottenProfilesRef.current.has(profile.id)) projectEntries(profile, next, messageOf(error));
            });
          } catch (failure) { if (!stopped) setState(current => ({ ...current, error: messageOf(failure) })); }
        }
      } finally { busy = false; }
    };
    const timer = setInterval(() => { void check(); }, 15_000);
    const wake = () => { void check(); };
    window.addEventListener('online', wake); document.addEventListener('visibilitychange', wake);
    return () => { stopped = true; clearInterval(timer); window.removeEventListener('online', wake); document.removeEventListener('visibilitychange', wake); };
  }, [state.activeProfile?.id, adoptConnection, refreshConnectionEntries, projectEntries]);

  useEffect(() => {
    if (pane) return;
    if (!state.ready) return;
    const automaticProfile = startupAutoConnectRef.current;
    if (automaticProfile === undefined) return;
    startupAutoConnectRef.current = undefined;
    if (state.activeProfile === automaticProfile) void connect(automaticProfile).catch(() => undefined);
  }, [connect, state.ready, state.activeProfile]);

  useEffect(() => {
    const owner = state.partnerWindowOwner, windows = window.jokoDesktop?.sessionWindows;
    if (pane || !windows || owner?.kind !== "group") return;
    return observeGroupWindowMessages(windows, owner, target => {
      if (partnerWindowOwnerRef.current !== owner || window.jokoDesktop?.sessionWindows !== windows) return;
      partnerWindowOwnerRef.current = target;
      setState(previous => previous.partnerWindowOwner === owner ? { ...previous, partnerWindowOwner: target } : previous);
    });
  }, [state.partnerWindowOwner]);

  useEffect(() => {
    if (pane) return;
    const owner = state.partnerWindowOwner, gateway = gatewayRef.current, profile = activeProfileRef.current;
    if (owner === undefined || gateway === undefined || profile === undefined
      || !partnerWindowMatchesProfile(owner, profile) || state.connectionState !== "connected") return;
    const abort = new AbortController(), generation = gatewayGenerationRef.current;
    const current = (): boolean => !abort.signal.aborted && gatewayRef.current === gateway
      && gatewayGenerationRef.current === generation && partnerWindowOwnerRef.current === owner
      && partnerWindowMatchesProfile(owner, activeProfileRef.current);
    const activate = async (): Promise<void> => {
      const resolution = owner.kind === "private"
        ? await resolvePartnerSourceSession(gateway, owner.conversationId, () => snapshotRef.current, abort.signal)
        : undefined;
      if (!current()) return;
      validatePartnerSourceOwner(profile, snapshotRef.current);
      let route: AppRoute;
      if (resolution) route = { kind: "session", sessionId: resolution.session.id, profileId: profile.id, partnerId: resolution.partner.id };
      else if (owner.messageLink !== undefined) {
        const link = parseNetworkMessageLink(owner.messageLink);
        if (!link || link.groupId !== owner.conversationId
          || !await readNetworkMessageLink(gateway.partnerNetworkApi(), profile.serverId, link, abort.signal)) {
          throw new Error(translate(resolveLocalePreference(preferencesRef.current.locale, systemLocale), "timeline.referenceUnavailable"));
        }
        if (!current()) return;
        validatePartnerSourceOwner(profile, snapshotRef.current);
        route = networkLinkRoute(profile, generation, link);
      } else route = { kind: "partners", groupId: owner.conversationId, profileId: profile.id };
      routeRef.current = route;
      const navigationRevision = ++navigationRevisionRef.current;
      setState(previous => ({ ...previous, route, navigationRevision, partnerWindowConnectionGeneration: generation, error: undefined }));
    };
    void activate().catch(error => {
      if (current()) setState(previous => ({ ...previous, error: messageOf(error) }));
    });
    return () => abort.abort();
  }, [state.partnerWindowOwner, state.connectionState, state.connectionGeneration]);

  const adoptManagedOrchestratorStatus = useCallback(async (status: JokoDesktopManagedOrchestratorStatus): Promise<void> => {
    if (status.state !== "ready") {
      if (status.state !== "starting") startupManagedLocalAutoPendingRef.current = false;
      const releaseManagedSelection = activeProfileRef.current?.managedLocal === true;
      if (releaseManagedSelection) {
        gatewayGenerationRef.current += 1;
        gatewayRef.current?.disconnect();
        gatewayRef.current = undefined;
        activeProfileRef.current = undefined;
        connectionStateRef.current = "disconnected";
      }
      setState((current) => ({
        ...current,
        managedOrchestratorStatus: status,
        ...(releaseManagedSelection || current.activeProfile?.managedLocal === true
          ? {
            activeProfile: undefined,
            connectionState: "disconnected" as const,
            snapshot: emptySnapshot(),
            statusMessage: undefined
          }
          : {})
      }));
      return;
    }
    const local = requireLocal(localRef.current);
    const reconciled = await reconcileManagedConnection(local, status.connection);
    const startupAutomaticPending = startupManagedLocalAutoPendingRef.current;
    startupManagedLocalAutoPendingRef.current = false;
    const selectedProfile = activeProfileRef.current;
    const shouldConnect = pendingManagedAutomaticConnectionEligible(
      startupAutomaticPending,
      connectionStateRef.current,
      selectedProfile
    );
    const releaseFailedLocalSelection = !shouldConnect && selectedProfile?.managedLocal === true;
    // Publish the same startup selection as an immediately ready service.
    // A disconnected render here exposes a second connect action during preflight.
    if (shouldConnect) startupAutoConnectRef.current = reconciled.profile;
    if (releaseFailedLocalSelection) {
      activeProfileRef.current = undefined;
      connectionStateRef.current = "disconnected";
    }
    setState((current) => ({
      ...current,
      managedOrchestratorStatus: status,
      profiles: profilesWithManagedConnection(current.profiles, reconciled.profile),
      ...(shouldConnect ? { activeProfile: reconciled.profile, connectionState: "connecting" as const } : {}),
      ...(releaseFailedLocalSelection ? { activeProfile: undefined, connectionState: "disconnected" as const } : {})
    }));
  }, []);

  useEffect(() => pane ? undefined : window.jokoDesktop?.managedOrchestrator?.onDatabaseCorrupted?.(() => {
    void adoptManagedOrchestratorStatus({ state: "retryableError", reason: "databaseCorrupted" });
  }), [adoptManagedOrchestratorStatus]);

  useEffect(() => {
    if (pane) return;
    if (state.managedOrchestratorStatus?.state !== "starting") return;
    if (managedRetryRef.current) return;
    const api = window.jokoDesktop?.managedOrchestrator;
    if (api === undefined) return;
    let cancelled = false;
    let polling = false;
    const timer = window.setInterval(() => {
      if (polling) return;
      polling = true;
      void api.getStatus().then((status) => {
        if (cancelled || status.state === "starting") return;
        window.clearInterval(timer);
        void adoptManagedOrchestratorStatus(status).catch((error: unknown) => {
          if (cancelled) return;
          startupManagedLocalAutoPendingRef.current = false;
          setState((current) => ({
            ...current,
            managedOrchestratorStatus: managedRecoveryStatus("identityConflict"),
            error: messageOf(error)
          }));
        });
      }).catch(() => {
        if (!cancelled) {
          window.clearInterval(timer);
          startupManagedLocalAutoPendingRef.current = false;
          setState((current) => ({
            ...current,
            managedOrchestratorStatus: { state: "retryableError", reason: "startFailed" }
          }));
        }
      }).finally(() => { polling = false; });
    }, 350);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [adoptManagedOrchestratorStatus, state.managedOrchestratorStatus?.state]);

  const retryManagedOrchestrator = useCallback(async (): Promise<void> => {
    const api = window.jokoDesktop?.managedOrchestrator;
    if (api === undefined) throw new Error("The Desktop-managed Joko service is unavailable.");
    startupManagedLocalAutoPendingRef.current = false;
    managedRetryRef.current = true;
    if (activeProfileRef.current?.managedLocal === true) {
      gatewayGenerationRef.current += 1;
      gatewayRef.current?.disconnect();
      gatewayRef.current = undefined;
      activeProfileRef.current = undefined;
      connectionStateRef.current = "disconnected";
    }
    setState((current) => ({
      ...current,
      managedOrchestratorStatus: { state: "starting" },
      ...(current.activeProfile?.managedLocal === true
        ? { activeProfile: undefined, connectionState: "disconnected" as const, snapshot: emptySnapshot(), statusMessage: undefined }
        : {}),
      error: undefined
    }));
    try {
      await adoptManagedOrchestratorStatus(await api.retry());
    } catch (error) {
      setState((current) => ({
        ...current,
        managedOrchestratorStatus: { state: "retryableError", reason: "startFailed" },
        ...(current.activeProfile?.managedLocal === true
          ? { activeProfile: undefined, connectionState: "disconnected" as const, snapshot: emptySnapshot(), statusMessage: undefined }
          : {}),
        error: messageOf(error)
      }));
    } finally {
      managedRetryRef.current = false;
    }
  }, [adoptManagedOrchestratorStatus]);

  const pairConnection = useCallback(async (origin: string, code: string, deviceName: string, options?: ConnectionSelectionOptions): Promise<void> => {
    startupManagedLocalAutoPendingRef.current = false;
    const automaticPreferenceIntent = options?.automatic === undefined ? undefined : ++automaticPreferenceIntentRef.current;
    const disconnectedRoute = explicitDisconnectRef.current ? routeRef.current : undefined;
    const generation = beginGatewayTransition();
    if (disconnectedRoute !== undefined) explicitDisconnectRef.current = true;
    activeProfileRef.current = undefined;
    connectionStateRef.current = "connecting";
    setState((current) => ({ ...current, activeProfile: undefined, connectionState: "connecting", error: undefined }));
    try {
      const normalizedOrigin = normalizeOrchestratorOrigin(origin);
      const pairingPublicKey = trustedEndpointPublicKey(normalizedOrigin);
      const pairingTransportKind = pairingPublicKey === undefined ? undefined : trustedEndpointTransportKind(normalizedOrigin, pairingPublicKey);
      const local = requireLocal(localRef.current);
      // Probe anonymously before decrypting any reusable credential. Reuse is
      // allowed only for the exact persisted node identity at this origin.
      const identity = await probeOrchestratorOrigin(normalizedOrigin);
      if (gatewayGenerationRef.current !== generation) return;
      const reusableProfiles = trustedReusablePairingProfiles(state.profiles, normalizedOrigin, identity.serverId, trustedEndpointPublicKey(normalizedOrigin));
      let reusableProfile: ConnectionProfile | undefined;
      let reusableAuthKey: string | undefined;
      for (const profile of reusableProfiles) {
        const candidate = await local.readAuthKey(profile);
        if (candidate !== undefined && candidate.length > 0) {
          reusableProfile = profile;
          reusableAuthKey = candidate;
          break;
        }
      }
      if (gatewayGenerationRef.current !== generation) return;
      if (pairingPublicKey !== undefined) rememberEndpointTrust({ origin: normalizedOrigin, endpointPublicKey: pairingPublicKey, serverId: identity.serverId, transportKind: pairingTransportKind });
      const pairingProfile = reusableProfile === undefined ? undefined : { ...reusableProfile, transportKind: pairingTransportKind };
      const result = await createOrchestratorGateway(pairingProfile, reusableAuthKey, {}).pair(normalizedOrigin, code, deviceName);
      if (gatewayGenerationRef.current !== generation) return;
      await local.saveProfile(result.profile, result.authKey);
      if (gatewayGenerationRef.current !== generation) return;
      const adoption = await tryAdoptRecoveredManagedConnection(result.profile);
      if (gatewayGenerationRef.current !== generation) return;
      const managedAdoption = managedOrchestratorStatusAfterExplicitPairing(adoption, result.profile);
      let connectedProfile = result.profile;
      let connectedAuthKey = result.authKey;
      let profiles: readonly ConnectionProfile[] | undefined;
      if (managedAdoption !== undefined) {
        await local.deleteProfile(result.profile.id);
        const reconciled = await reconcileManagedConnection(local, managedAdoption.connection);
        connectedProfile = reconciled.profile;
        profiles = reconciled.profiles;
        const managedAuthKey = await local.readAuthKey(connectedProfile);
        if (managedAuthKey === undefined || managedAuthKey.length === 0) {
          throw new Error("Desktop did not persist the rotated local Joko credential.");
        }
        connectedAuthKey = managedAuthKey;
        await local.saveProfile(connectedProfile, connectedAuthKey);
      }
      if (gatewayGenerationRef.current !== generation) return;
      forgottenProfilesRef.current.delete(connectedProfile.id);
      machineCacheAuthorityRef.current.set(connectedProfile.id, { profileKey: remoteMachineProfileKey(connectedProfile), revoked: false });
      let navigation: Pick<ControllerState, "route" | "navigationRevision"> | undefined;
      if (explicitDisconnectRef.current && disconnectedRoute?.kind === "session" && routeRef.current === disconnectedRoute
        && window.location.hash === appRouteHash(disconnectedRoute)
        && (disconnectedRoute.serverId !== undefined ? disconnectedRoute.serverId !== connectedProfile.serverId
          : disconnectedRoute.profileId !== undefined && disconnectedRoute.profileId !== connectedProfile.id)) {
        const route: AppRoute = { kind: "newSession" };
        window.history.replaceState(window.history.state, "", appRouteHash(route));
        routeRef.current = route;
        navigation = { route, navigationRevision: ++navigationRevisionRef.current };
      }
      explicitDisconnectRef.current = false;
      setState((current) => ({
        ...current,
        ...navigation,
        profiles: profiles ?? [...current.profiles.filter((profile) => profile.id !== connectedProfile.id), connectedProfile],
        activeProfile: connectedProfile,
        // The bundled service lifecycle remains independent when this pairing
        // is an ordinary remote connection. Exact local recovery adoption may
        // replace it with the rotated managed authority.
        managedOrchestratorStatus: managedAdoption ?? current.managedOrchestratorStatus,
        connectionState: "connecting",
        error: undefined
      }));
      const bound = bindGateway(connectedProfile, connectedAuthKey, generation);
      await bound.connect();
      if (gatewayGenerationRef.current !== generation) bound.disconnect();
      else {
        const recentProfile = { ...connectedProfile, lastConnectedAt: Date.now() };
        await local.saveProfile(recentProfile, connectedAuthKey);
        if (gatewayGenerationRef.current !== generation) {
          bound.disconnect();
          return;
        }
        activeProfileRef.current = recentProfile;
        setState((current) => ({
          ...current,
          setupEntryGeneration: reusableProfile === undefined ? generation : undefined,
          activeProfile: recentProfile,
          profiles: [...current.profiles.filter((profile) => profile.id !== recentProfile.id), recentProfile]
        }));
        await commitAutomaticConnectionChoice(recentProfile, options?.automatic, generation, automaticPreferenceIntent);
      }
    } catch (error) {
      if (gatewayGenerationRef.current === generation) {
        gatewayGenerationRef.current += 1;
        const bound = gatewayRef.current;
        gatewayRef.current = undefined;
        bound?.disconnect();
        setState((current) => ({
          ...current,
          activeProfile: undefined,
          connectionState: "disconnected",
          snapshot: emptySnapshot(),
          statusMessage: undefined,
          error: messageOf(error)
        }));
        activeProfileRef.current = undefined;
        connectionStateRef.current = "disconnected";
      }
      throw error;
    }
  }, [beginGatewayTransition, bindGateway, commitAutomaticConnectionChoice, state.profiles]);
  const pair = useCallback(async (origin: string, code: string, deviceName: string, options?: ConnectionSelectionOptions): Promise<void> => {
    const intent = ++machineSwitchIntentRef.current, leave = beginConnectionLeave();
    try {
      if (!await leave.confirm() || !leave.current() || machineSwitchIntentRef.current !== intent) return;
      const normalized = normalizeOrchestratorOrigin(origin), key = trustedEndpointPublicKey(normalized);
      if (key) {
        const identity = await probeOrchestratorOrigin(normalized);
        if (!leave.current() || machineSwitchIntentRef.current !== intent) return;
        const profile = profilesRef.current.find(p => p.serverId === identity.serverId && p.endpointPublicKey === key);
        if (profile) {
          const local = requireLocal(localRef.current), owner = webEntryOwner(profile), kind = trustedEndpointTransportKind(normalized, key);
          const endpointTransport = trustedEndpointTransport(normalized, key, kind);
          const entryId = await local.withConnectionEntryLock(profile.id, async () => {
            let saved = await local.readConnectionEntries(profile);
            if (!saved) { await local.loadEndpointTransport(profile); saved = initialConnectionEntries(owner, profile); }
            const next = acceptInvitedConnectionEntry(owner, saved, { origin: normalized, endpointPublicKey: key, serverId: identity.serverId,
              transportKind: kind, endpointTransport }, randomUuid());
            if (!leave.current() || machineSwitchIntentRef.current !== intent || forgottenProfilesRef.current.has(profile.id)) throw new Error('The selected node changed.');
            await local.writeConnectionEntries(profile, next.saved); return next.entryId;
          });
          if (leave.current() && machineSwitchIntentRef.current === intent) await adoptConnection(profile, { ...options, entryId });
          return;
        }
      }
      await pairConnection(origin, code, deviceName, options);
    } finally { leave.finish(); }
  }, [beginConnectionLeave, pairConnection, adoptConnection]);

  const disconnectNow = useCallback(async (): Promise<void> => {
    entryAttemptRef.current?.abort();
    explicitDisconnectRef.current = true;
    startupAutoConnectRef.current = undefined;
    startupManagedLocalAutoPendingRef.current = false;
    automaticPreferenceIntentRef.current += 1;
    machineSwitchIntentRef.current += 1;
    navigationRequestRef.current += 1;
    navigationAbortRef.current?.abort();
    navigationAbortRef.current = undefined;
    const pendingNavigation = navigationHashHandoffRef.current;
    navigationHashHandoffRef.current = undefined;
    if (pendingNavigation !== undefined && window.location.hash === pendingNavigation.targetHash) {
      window.history.replaceState(window.history.state, "", pendingNavigation.rollbackHash);
    }
    gatewayGenerationRef.current += 1;
    const previous = gatewayRef.current;
    gatewayRef.current = undefined;
    previous?.disconnect();
    activeProfileRef.current = undefined;
    connectionStateRef.current = "disconnected";
    setState((current) => ({
      ...current,
      activeProfile: undefined,
      connectionState: "disconnected",
      snapshot: emptySnapshot(),
      statusMessage: undefined
    }));
  }, []);
  const disconnectProfile = useCallback(async (): Promise<boolean> => {
    machineSwitchIntentRef.current += 1;
    const leave = beginConnectionLeave();
    try {
      if (!await leave.confirm() || !leave.current()) return false;
      await disconnectNow(); return true;
    } finally { leave.finish(); }
  }, [beginConnectionLeave, disconnectNow]);
  const disconnect = useCallback(async (): Promise<void> => { await disconnectProfile(); }, [disconnectProfile]);

  const removeProfile = useCallback(async (profile: ConnectionProfile, leaveConfirmed = false): Promise<void> => {
    const profileId = profile.id;
    assertSavedConnectionOwner(profile, profilesRef.current.find(candidate => candidate.id === profileId));
    if (activeProfileRef.current?.id === profileId) {
      if (leaveConfirmed) await disconnectNow();
      else if (!await disconnectProfile()) return;
    }
    const local = requireLocal(localRef.current);
    forgottenProfilesRef.current.add(profileId);
    entryAttemptRef.current?.abort();
    try {
      await local.withConnectionEntryLock(profileId, async () => {
        assertSavedConnectionOwner(profile, (await local.listProfiles()).find(candidate => candidate.id === profileId));
        partnerDirectoryRef.current?.invalidate(profileId);
        if (automaticConnectionTargetMatchesProfile(preferencesRef.current.automaticConnectionTarget, profileId, state.profiles)) {
          automaticPreferenceIntentRef.current += 1;
          await updatePreferences({ automaticConnectionTarget: undefined });
        }
        const machineSelection = preferencesRef.current.machineSelection;
        if (machineSelection !== "all" && machineSelection.includes(profileId)) {
          await updatePreferences({ machineSelection: machineSelection.filter((candidate) => candidate !== profileId) });
        }
        await local.deleteProfile(profile);
      });
    } catch (error) { forgottenProfilesRef.current.delete(profileId); throw error; }
    profilesRef.current = profilesRef.current.filter(profile => profile.id !== profileId);
    setState((current) => {
      const machinePresenceByProfile = { ...current.machinePresenceByProfile };
      delete machinePresenceByProfile[profileId];
      return {
        ...current,
        profiles: current.profiles.filter((profile) => profile.id !== profileId),
        machineCaches: current.machineCaches.filter((cache) => cache.profileId !== profileId),
        machinePresenceByProfile
      };
    });
  }, [disconnectNow, disconnectProfile, state.profiles, updatePreferences]);

  const forgetProfile = useCallback(async (profileId: string): Promise<void> => {
    const profile = state.profiles.find((candidate) => candidate.id === profileId);
    if (profile?.managedLocal === true) {
      throw new Error("Use Log out to remove the Desktop-managed local connection.");
    }
    if (profile) await removeProfile(profile);
  }, [removeProfile, state.profiles]);

  const logoutProfile = useCallback(async (profileId: string): Promise<void> => {
    const profile = state.profiles.find((candidate) => candidate.id === profileId);
    if (profile === undefined) throw new Error("The selected connection profile no longer exists.");
    const leave = activeProfileRef.current?.id === profileId ? beginConnectionLeave() : undefined;
    try {
    if (leave && (!await leave.confirm() || !leave.current())) return;
    await logoutConnectionProfile({
      profile,
      logoutConnection: (connectionId) => {
        const current = gatewayRef.current;
        if (current === undefined) throw new Error("Connect to Joko before performing this action.");
        return current.logoutConnection(connectionId);
      },
      completeManagedLogout: async () => {
        const api = window.jokoDesktop?.managedOrchestrator;
        if (api === undefined) throw new Error("The Desktop-managed Joko service is unavailable.");
        const status = await api.completeLogout();
        if (status.state !== "disabled") throw new Error("Desktop did not complete local Joko logout.");
        setState((current) => ({ ...current, managedOrchestratorStatus: status }));
      },
      deleteProfile: () => removeProfile(profile, true)
    });
    } finally { leave?.finish(); }
  }, [beginConnectionLeave, removeProfile, state.profiles]);

  const navigate = useCallback<AppController["navigate"]>((route, options) => {
    const embedded = paneRef.current;
    if (embedded) {
      if (embedded.binding.isCurrent()) embedded.navigate(route, options);
      else options?.onSettled?.();
      return;
    }
    if (partnerApplicationWindowIdentity(window.location) !== undefined) {
      options?.onSettled?.();
      return;
    }
    const externalOwnerIsCurrent = (): boolean => {
      if (options?.signal?.aborted === true) return false;
      try {
        return options?.isCurrent?.() !== false;
      } catch {
        return false;
      }
    };
    if (!externalOwnerIsCurrent()) {
      options?.onSettled?.();
      return;
    }
    connectionLeaveRef.current?.abort();
    const previousHandoff = navigationHashHandoffRef.current;
    navigationHashHandoffRef.current = undefined;
    navigationAbortRef.current?.abort();
    if (previousHandoff !== undefined && window.location.hash === previousHandoff.targetHash) {
      window.history.replaceState(window.history.state, "", previousHandoff.rollbackHash);
    }
    const requestId = ++navigationRequestRef.current;
    const requestAbort = new AbortController();
    navigationAbortRef.current = requestAbort;
    const signal = options?.signal === undefined
      ? requestAbort.signal
      : AbortSignal.any([requestAbort.signal, options.signal]);
    const ownerIsCurrent = (): boolean => navigationRequestRef.current === requestId
      && !signal.aborted
      && externalOwnerIsCurrent();
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", finish);
      if (navigationRequestRef.current === requestId && navigationAbortRef.current === requestAbort) {
        navigationAbortRef.current = undefined;
      }
      options?.onSettled?.();
    };
    if (options?.onSettled !== undefined) signal.addEventListener("abort", finish, { once: true });
    if (!ownerIsCurrent()) {
      finish();
      return;
    }
    const resolvedProfileId = route.kind === "session" ? route.serverId === undefined ? activeProfileRef.current?.id : taskLinkSourceProfileId(
      profilesRef.current.map(profile => ({ profileId: profile.id, serverId: profile.serverId })),
      activeProfileRef.current?.id, route.profileId, route.serverId) : undefined;
    const effectiveRoute: AppRoute = route.kind === "session" && route.profileId === undefined && resolvedProfileId !== undefined
      ? { ...route, profileId: resolvedProfileId } : route;
    const hash = options?.exactHash ?? appRouteHash(effectiveRoute);
    const commit = (): void => {
      if (!ownerIsCurrent()) {
        finish();
        return;
      }
      if (window.location.hash === hash) {
        explicitDisconnectRef.current = false;
        routeRef.current = effectiveRoute;
        navigationHashHandoffRef.current = undefined;
        const navigationRevision = ++navigationRevisionRef.current;
        setState((current) => ({
          ...current,
          route: effectiveRoute,
          navigationRevision
        }));
        finish();
      } else if (options?.replace === true) {
        explicitDisconnectRef.current = false;
        routeRef.current = effectiveRoute;
        navigationHashHandoffRef.current = undefined;
        window.history.replaceState(window.history.state, "", hash);
        const navigationRevision = ++navigationRevisionRef.current;
        setState((current) => ({
          ...current,
          route: effectiveRoute,
          navigationRevision
        }));
        finish();
      } else {
        navigationHashHandoffRef.current = {
          targetHash: hash,
          ...(effectiveRoute.kind === "session" && effectiveRoute.openAtLatest ? { openAtLatest: true } : {}),
          ...(effectiveRoute.kind === "partners" && effectiveRoute.groupMessage ? { groupMessage: effectiveRoute.groupMessage } : {}),
          ...(effectiveRoute.kind === "partners" && effectiveRoute.rosterSelection ? { rosterSelection: effectiveRoute.rosterSelection } : {}),
          rollbackHash: window.location.hash,
          requestId,
          signal,
          isCurrent: ownerIsCurrent,
          ...(options?.onSettled === undefined ? {} : { finish })
        };
        window.location.hash = hash;
      }
    };
    const leave = workspaceRouteLeaveRequest(routeRef.current, effectiveRoute);
    const leavePartner = appRouteHash(routeRef.current) === hash ? undefined : requestPartnerNavigationLeave(signal);
    const leaveExtension = requestExtensionNavigationLeave(activeProfileRef.current, routeRef.current, effectiveRoute, signal);
    const afterPartner = (): void => {
      if (!ownerIsCurrent()) { finish(); return; }
      if (leave === undefined) { commit(); return; }
      const onCancel = options?.onWorkspaceLeaveCancel;
      void requestWorkspaceDocumentLeave({ ...leave, signal, ...(onCancel === undefined ? {} : {
        onCancel: () => { if (ownerIsCurrent()) onCancel(); }
      }) }).then(accepted => {
        if (accepted && ownerIsCurrent()) commit(); else finish();
      }, finish);
    };
    const afterExtension = (): void => {
      if (leavePartner === undefined) afterPartner();
      else void leavePartner.then(accepted => { if (accepted) afterPartner(); else finish(); }, finish);
    };
    if (leaveExtension === undefined) afterExtension();
    else void leaveExtension.then(accepted => { if (accepted) afterExtension(); else finish(); }, finish);
  }, [updatePreferences]);

  useEffect(() => {
    if (pane) return;
    if (!state.ready) return;
    const directory = partnerDirectoryRef.current!;
    const changed = directory.sync(state.profiles);
    if (changed.length > 0) void directory.refreshAll(changed);
  }, [state.ready, state.profiles]);

  useEffect(() => {
    if (pane) return;
    if (!state.ready) return;
    const directory = partnerDirectoryRef.current!;
    let shown = true;
    const foreground = (): void => {
      const active = shown && document.visibilityState !== "hidden";
      directory.setForeground(active);
      if (active) void directory.refreshAll();
    };
    const hide = (): void => { shown = false; foreground(); };
    const show = (): void => { shown = true; foreground(); };
    document.addEventListener("visibilitychange", foreground);
    window.addEventListener("pagehide", hide); window.addEventListener("pageshow", show);
    foreground();
    const timer = window.setInterval(() => void directory.refreshAll(), 30_000);
    return () => { window.clearInterval(timer); document.removeEventListener("visibilitychange", foreground);
      window.removeEventListener("pagehide", hide); window.removeEventListener("pageshow", show); directory.dispose(); };
  }, [state.ready]);

  const openSourcePartner = useCallback(async (sourceKey: string, partnerId: string, destination: PartnerDestination): Promise<void> => {
    connectionLeaveRef.current?.abort();
    const intent = ++machineSwitchIntentRef.current;
    const routeHash = appRouteHash(routeRef.current), locationHash = window.location.hash, navigationRevision = navigationRevisionRef.current;
    const abort = new AbortController();
    const retire = (): void => abort.abort();
    const current = (): boolean => !abort.signal.aborted && document.visibilityState !== "hidden"
      && machineSwitchIntentRef.current === intent && appRouteHash(routeRef.current) === routeHash
      && window.location.hash === locationHash && navigationRevisionRef.current === navigationRevision;
    window.addEventListener("pagehide", retire);
    try {
      const leave = requestPartnerNavigationLeave(abort.signal);
      if (leave !== undefined && !await leave) return;
      if (!current()) return;
      const directory = partnerDirectoryRef.current!;
      const profile = directory.getProfile(sourceKey);
      if (profile === undefined || !profilesRef.current.some(candidate => partnerSourceKey(candidate) === sourceKey)) throw new Error("The Partner source is no longer saved on this client.");
      const preparing = destination === "preparation";
      const review = typeof destination === "object" ? destination : undefined;
      if (review?.kind === "transfer" && (directory.getProfile(review.targetKey)?.serverId === profile.serverId
        || !directory.getSources().some(item => item.key === review.targetKey && item.status === "online"))) {
        throw new Error("The selected computer is unavailable.");
      }
      if (review?.kind === "duplicate" && (!activeProfileRef.current || partnerSourceKey(activeProfileRef.current) !== sourceKey)) {
        throw new Error("Open this Partner on its original computer before duplicating it.");
      }
      if (review && !directory.getSources().some(source => source.key === sourceKey && source.epoch === review.epoch
        && source.status === "online" && source.rows.some(row => row.id === partnerId && row.revision === review.revision
          && row.displayName === review.name))) throw new Error("The selected Partner is no longer available.");
      const resolved = preparing ? undefined : await directory.resolve(sourceKey, partnerId, abort.signal);
      const originalPartner = preparing ? await directory.resolvePreparationProfile(sourceKey, partnerId, abort.signal) : resolved!.partner;
      if (!current()) return;
      if (review && (review.revision !== originalPartner.revision || review.name !== originalPartner.displayName)) {
        throw new Error("The selected Partner changed. Refresh the directory.");
      }
      const targetKey = review?.kind === "transfer" ? review.targetKey : sourceKey;
      const target = directory.getProfile(targetKey);
      if (!target || !profilesRef.current.some(candidate => partnerSourceKey(candidate) === targetKey)
        || review?.kind === "transfer" && (profile.serverId === target.serverId || !directory.getSources().some(item =>
          item.key === targetKey && item.status === "online"))) throw new Error("The selected computer is unavailable.");
      if (activeProfileRef.current === undefined || partnerSourceKey(activeProfileRef.current) !== targetKey || connectionStateRef.current !== "connected") {
        if (!await connectProfile(target, undefined, current)) return;
      }
      if (!current()) return;
      const active = activeProfileRef.current, gateway = gatewayRef.current, generation = gatewayGenerationRef.current;
      if (active === undefined || partnerSourceKey(active) !== targetKey || gateway === undefined || connectionStateRef.current !== "connected") throw new Error("The selected Partner node could not be adopted.");
      if (review?.kind === "transfer") {
        validatePartnerSourceOwner(active, snapshotRef.current);
        navigate({ kind: "partners", rosterSelection: { kind: "transfer", sourceKey, targetKey, partnerId,
          name: review.name, revision: review.revision.toString(), homeTargetId: originalPartner.homeTargetId,
          sessionId: resolved!.link.sessionId, connectionGeneration: generation, serviceGeneration: String(snapshotRef.current.generation) } }, {
          signal: abort.signal,
          isCurrent: () => !abort.signal.aborted && document.visibilityState !== "hidden" && machineSwitchIntentRef.current === intent
            && gatewayGenerationRef.current === generation && gatewayRef.current === gateway
            && profilesRef.current.some(candidate => partnerSourceKey(candidate) === sourceKey)
            && activeProfileRef.current !== undefined && partnerSourceKey(activeProfileRef.current) === targetKey
        });
        return;
      }
      const verified = preparing ? undefined : await resolvePartnerSourceSession(gateway, partnerId, () => snapshotRef.current, abort.signal);
      const verifiedPartner = preparing ? await resolvePartnerSourceProfile(gateway, partnerId, abort.signal) : verified!.partner;
      if (!current() || gatewayGenerationRef.current !== generation || gatewayRef.current !== gateway) return;
      validatePartnerSourceOwner(active, snapshotRef.current);
      if (originalPartner.id !== verifiedPartner.id || originalPartner.homeTargetId !== verifiedPartner.homeTargetId
        || (preparing && verifiedPartner.profileVersion < originalPartner.profileVersion)
        || (!preparing && resolved!.link.sessionId !== verified!.link.sessionId)) throw new Error("The Partner relationship changed while connecting. Refresh before opening it.");
      if (review && (review.revision !== verifiedPartner.revision || review.name !== verifiedPartner.displayName)) {
        throw new Error("The selected Partner changed. Refresh the directory.");
      }
      navigate(review ? { kind: "partners", rosterSelection: { kind: review.kind, sourceKey, partnerId, connectionGeneration: generation,
        serviceGeneration: snapshotRef.current.generation.toString(), revision: review.revision.toString(), name: review.name } }
        : preparing ? { kind: "partners", partnerId, profileId: profile.id, preparation: true }
        : destination === "settings" ? { kind: "partners", partnerId, profileId: profile.id } : { kind: "session", profileId: profile.id, partnerId, sessionId: verified!.session.id }, {
        signal: abort.signal,
        isCurrent: () => !abort.signal.aborted && document.visibilityState !== "hidden" && machineSwitchIntentRef.current === intent
          && gatewayGenerationRef.current === generation && gatewayRef.current === gateway && activeProfileRef.current !== undefined
          && partnerSourceKey(activeProfileRef.current) === sourceKey && profilesRef.current.some(candidate => partnerSourceKey(candidate) === sourceKey)
      });
    } finally { window.removeEventListener("pagehide", retire); }
  }, [connectProfile, navigate]);

  useEffect(() => {
    if (pane) return;
    const route = state.route;
    if (!state.ready || route.kind !== "partners" || !route.profileId || !route.partnerId || explicitDisconnectRef.current) return;
    if (state.activeProfile?.id === route.profileId && ["connected", "connecting"].includes(state.connectionState)) return;
    const profile = profilesRef.current.find(candidate => candidate.id === route.profileId);
    if (profile === undefined) return;
    void openSourcePartner(partnerSourceKey(profile), route.partnerId, route.preparation ? "preparation" : "settings").catch(error => setState(current => ({ ...current, error: messageOf(error) })));
  }, [state.ready, state.route, state.activeProfile?.id, state.connectionState, openSourcePartner]);

  const machineCacheRevoked = useCallback((profile: ConnectionProfile): boolean => {
    const authority = machineCacheAuthorityRef.current.get(profile.id);
    return profile.managedLocal !== true && authority?.revoked === true && authority.profileKey === remoteMachineProfileKey(profile);
  }, []);

  const currentMachineCacheOwner = useCallback((profile: ConnectionProfile, authority: MachineCacheAuthority | undefined): boolean => {
    const profileKey = remoteMachineProfileKey(profile);
    return machineCacheAuthorityRef.current.get(profile.id) === authority
      && !forgottenProfilesRef.current.has(profile.id)
      && profilesRef.current.some(candidate => remoteMachineProfileKey(candidate) === profileKey);
  }, []);

  const revokeMachineCache = useCallback(async (profile: ConnectionProfile, local: LocalState): Promise<void> => {
    const profileKey = remoteMachineProfileKey(profile);
    const retired = { profileKey, revoked: true };
    machineCacheAuthorityRef.current.set(profile.id, retired);
    const binding = remoteMachineGatewaysRef.current.get(profile.id);
    if (binding?.profileKey === profileKey) {
      remoteMachineGatewaysRef.current.delete(profile.id);
      if (binding.retryTimer !== undefined) window.clearTimeout(binding.retryTimer);
      if (binding.activityTimer !== undefined) window.clearTimeout(binding.activityTimer);
      binding.stopDeletions?.();
      binding.gateway?.disconnect();
    }
    setState(current => machineCacheAuthorityRef.current.get(profile.id) === retired ? ({
      ...current,
      machineCaches: current.machineCaches.filter(cache => cache.profileId !== profile.id),
      remoteMachineSnapshots: omitRecordKey(current.remoteMachineSnapshots, profile.id),
      nativeTaskStatusLiveSources: current.nativeTaskStatusLiveSources?.filter(source => source.profile.id !== profile.id),
      machinePresenceByProfile: { ...current.machinePresenceByProfile, [profile.id]: "accessDenied" }
    }) : current);
    await Promise.all([
      local.deleteMachineCache(profile.id),
      ...(shouldDeleteInvalidatedConnectionCredential(profile) ? [local.deleteAuthKey(profile.id)] : [])
    ]);
  }, []);

  const loadMachineSnapshot = useCallback(async (profile: ConnectionProfile, preferLive = false,
    verify?: (gateway: OrchestratorGateway, snapshot: AppSnapshot) => Promise<void>): Promise<AppSnapshot> => {
    const authority = machineCacheAuthorityRef.current.get(profile.id);
    const current = (): boolean => currentMachineCacheOwner(profile, authority);
    const assertCurrent = (): void => {
      if (machineCacheRevoked(profile)) throw new MachineAccessDeniedError("This machine no longer accepts the saved connection. Pair it again.");
      if (!current()) throw new MachineSnapshotRetiredError("The saved machine changed while reading its task directory.");
    };
    assertCurrent();
    const profileKey = remoteMachineProfileKey(profile);
    const active = activeProfileRef.current;
    if (active && remoteMachineProfileKey(active) === profileKey && connectionStateRef.current === "connected") {
      const gateway = gatewayRef.current, snapshot = snapshotRef.current;
      if (verify) {
        if (!gateway) throw new MachineSnapshotRetiredError("The connection is unavailable.");
        await verify(gateway, snapshot);
        assertCurrent();
        if (gateway !== gatewayRef.current) throw new MachineSnapshotRetiredError("The connection changed.");
      }
      return snapshot;
    }
    if (preferLive) {
      const live = remoteMachineGatewaysRef.current.get(profile.id);
      const presence = machinePresenceByProfileRef.current[profile.id];
      if (live?.connected && live.profileKey === profileKey && live.gateway !== undefined && live.liveEpoch !== undefined
        && live.snapshot !== undefined && presence !== "identityMismatch" && presence !== "accessDenied" && presence !== "offline") {
        const snapshot = live.snapshot, epoch = live.liveEpoch;
        if (verify) {
          await verify(live.gateway, snapshot);
          assertCurrent();
          if (!live.connected || live.liveEpoch !== epoch || remoteMachineGatewaysRef.current.get(profile.id) !== live) {
            throw new MachineSnapshotRetiredError("The connection changed.");
          }
        }
        return snapshot;
      }
    }
    const local = requireLocal(localRef.current);
    await local.loadEndpointTransport(profile);
    assertCurrent();
    rememberEndpointTrust(profile);
    const identity = await probeOrchestratorOrigin(profile.origin);
    assertCurrent();
    if (identity.serverId !== profile.serverId) {
      await local.deleteMachineCache(profile.id);
      assertCurrent();
      setState((value) => current() ? ({
        ...value,
        machineCaches: value.machineCaches.filter((cache) => cache.profileId !== profile.id),
        machinePresenceByProfile: { ...value.machinePresenceByProfile, [profile.id]: "identityMismatch" }
      }) : value);
      throw new MachineIdentityError("This address now belongs to a different Joko node. Pair it again before switching machines.");
    }
    const authKey = await local.readAuthKey(profile);
    assertCurrent();
    if (authKey === undefined) throw new Error("The saved connection secret is unavailable. Pair this device again.");
    let captured: AppSnapshot | undefined;
    let invalidated: GatewayError | undefined;
    const transient = createOrchestratorGateway(profile, authKey, {
      onSnapshot: (snapshot) => { captured = snapshot; },
      onAuthenticationInvalidated: (error) => { invalidated = error; }
    });
    try {
      await transient.connect();
      if (invalidated) throw invalidated;
      if (verify) {
        if (!captured) throw new Error("The machine returned no authoritative task snapshot.");
        assertCurrent();
        await verify(transient, captured);
        if (invalidated) throw invalidated;
      }
    } catch (error) {
      assertCurrent();
      if (isEndpointTrustError(error)) {
        machineFailureBackoffRef.current.set(profile.id, { failures: 0, retryAt: Infinity, profileKey: remoteMachineProfileKey(profile) });
        throw error;
      }
      if (invalidated) {
        await revokeMachineCache(profile, local);
        throw new MachineAccessDeniedError("This machine no longer accepts the saved connection. Pair it again.");
      }
      throw error;
    } finally {
      transient.disconnect();
    }
    assertCurrent();
    // A background directory read may finish after this profile became the primary
    // gateway. Its earlier snapshot cannot replace the primary's cache or presence.
    const connected = activeProfileRef.current;
    if (connected?.id === profile.id && connectionStateRef.current === "connected") {
      assertSavedConnectionOwner(profile, connected);
      return snapshotRef.current;
    }
    if (captured === undefined) throw new Error("The machine returned no authoritative task snapshot.");
    const cache = machineCacheFromSnapshot(profile, captured);
    await local.saveMachineCache(cache);
    assertCurrent();
    setState((value) => current() && !(value.activeProfile?.id === profile.id && value.connectionState === "connected") ? ({
      ...value,
      machineCaches: upsertMachineCache(value.machineCaches, cache),
      machinePresenceByProfile: { ...value.machinePresenceByProfile, [profile.id]: "online" }
    }) : value);
    return captured;
  }, [currentMachineCacheOwner, machineCacheRevoked, revokeMachineCache]);

  const runMachineRefresh = useCallback((manual: boolean): Promise<void> => {
    const inFlight = machineRefreshPromiseRef.current;
    if (inFlight !== undefined) return inFlight;
    const refresh = (async (): Promise<void> => {
      const generation = ++machineRefreshGenerationRef.current;
      const profiles = [...profilesRef.current];
      const owners = new Map(profiles.map(profile => [profile.id, {
        profile, authority: machineCacheAuthorityRef.current.get(profile.id)
      }] as const));
      const active = activeProfileRef.current;
      const selected = new Set(selectedMachineProfileIds(preferencesRef.current.machineSelection, profiles));
      if (manual) {
        setState((current) => ({
          ...current,
          machinePresenceByProfile: {
            ...current.machinePresenceByProfile,
            ...Object.fromEntries(profiles.map((profile) => [
              profile.id,
              machineCacheRevoked(profile) ? "accessDenied"
                : profile.id === current.activeProfile?.id && current.connectionState === "connected" ? "current" : "checking"
            ] as const))
          }
        }));
      }
      const local = requireLocal(localRef.current);
      const results = await Promise.all([...owners.values()].map(async ({ profile, authority }): Promise<readonly [string, MachinePresenceView] | undefined> => {
        if (machineCacheRevoked(profile)) return [profile.id, "accessDenied"];
        if (profile.id === active?.id) {
          if (connectionStateRef.current === "connected") return [profile.id, "current"];
          if (connectionStateRef.current === "connecting") return undefined;
        }
        const liveBinding = remoteMachineGatewaysRef.current.get(profile.id);
        if (!manual && liveBinding?.connected && liveBinding.profileKey === remoteMachineProfileKey(profile)) {
          return [profile.id, "online"];
        }
        let backoff = machineFailureBackoffRef.current.get(profile.id);
        if (backoff?.profileKey !== undefined && backoff.profileKey !== remoteMachineProfileKey(profile)) {
          machineFailureBackoffRef.current.delete(profile.id); backoff = undefined;
        }
        if (!manual && backoff !== undefined && backoff.retryAt > Date.now()) return undefined;
        try {
          await local.loadEndpointTransport(profile);
          if (!currentMachineCacheOwner(profile, authority)) return undefined;
          rememberEndpointTrust(profile);
          const identity = await probeOrchestratorOrigin(profile.origin);
          if (!currentMachineCacheOwner(profile, authority)) return undefined;
          machineFailureBackoffRef.current.delete(profile.id);
          if (identity.serverId !== profile.serverId) {
            await local.deleteMachineCache(profile.id);
            if (machineRefreshGenerationRef.current === generation) {
              setState((current) => currentMachineCacheOwner(profile, authority) ? ({
                ...current, machineCaches: current.machineCaches.filter((cache) => cache.profileId !== profile.id)
              }) : current);
            }
            return [profile.id, "identityMismatch"];
          }
          if (!selected.has(profile.id)) return [profile.id, "online"];
          try {
            await loadMachineSnapshot(profile);
            return [profile.id, "online"];
          } catch (error) {
            if (error instanceof MachineAccessDeniedError) return [profile.id, "accessDenied"];
            if (error instanceof MachineSnapshotRetiredError) return undefined;
            if (error instanceof MachineIdentityError || isEndpointTrustError(error)) return [profile.id, "identityMismatch"];
            return [profile.id, "online"];
          }
        } catch (error) {
          if (!currentMachineCacheOwner(profile, authority)) return undefined;
          if (isEndpointTrustError(error)) {
            machineFailureBackoffRef.current.set(profile.id, { failures: 0, retryAt: Infinity, profileKey: remoteMachineProfileKey(profile) });
            return [profile.id, "identityMismatch"];
          }
          const previous = machineFailureBackoffRef.current.get(profile.id)?.failures ?? 0;
          const failures = previous + 1;
          machineFailureBackoffRef.current.set(profile.id, {
            failures,
            retryAt: Date.now() + machineRetryDelayMs(profile.id, failures)
          });
          return [profile.id, "offline"];
        }
      }));
      if (machineRefreshGenerationRef.current !== generation) return;
      setState((current) => ({
        ...current,
        machinePresenceByProfile: {
          ...current.machinePresenceByProfile,
          ...Object.fromEntries(results.flatMap((entry): ReadonlyArray<readonly [string, MachinePresenceView]> => {
            if (entry === undefined) return [];
            const owner = owners.get(entry[0]);
            if (!owner || !currentMachineCacheOwner(owner.profile, owner.authority)) return [];
            // Only the active authenticated gateway can publish "current". A refresh
            // cannot demote it or restore a former owner after a switch.
            const primary = current.activeProfile?.id === entry[0] && current.connectionState === "connected";
            if (entry[1] === "current" && !primary || primary && (entry[1] === "online" || entry[1] === "offline")) return [];
            return [entry];
          }))
        }
      }));
    })();
    machineRefreshPromiseRef.current = refresh;
    void refresh.then(() => {
      if (machineRefreshPromiseRef.current === refresh) machineRefreshPromiseRef.current = undefined;
    }, () => {
      if (machineRefreshPromiseRef.current === refresh) machineRefreshPromiseRef.current = undefined;
    });
    return refresh;
  }, [currentMachineCacheOwner, loadMachineSnapshot, machineCacheRevoked]);

  const refreshMachines = useCallback((): Promise<void> => runMachineRefresh(true), [runMachineRefresh]);

  const openMachineCatalog = useCallback(async (
    profileId: string, tab: "extensions" | "skills", signal?: AbortSignal
  ): Promise<boolean> => {
    connectionLeaveRef.current?.abort();
    const intent = ++machineSwitchIntentRef.current;
    const profile = profilesRef.current.find(candidate => candidate.id === profileId);
    if (!profile) throw new Error("The selected catalog node is no longer saved on this client.");
    const key = remoteMachineProfileKey(profile);
    let hash = appRouteHash(routeRef.current), locationHash = window.location.hash, navigationRevision = navigationRevisionRef.current;
    const abort = new AbortController();
    const retire = (): void => abort.abort();
    const combined = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
    let generation = gatewayGenerationRef.current;
    const current = (): boolean => !combined.aborted && machineSwitchIntentRef.current === intent
      && gatewayGenerationRef.current === generation && appRouteHash(routeRef.current) === hash
      && window.location.hash === locationHash && navigationRevisionRef.current === navigationRevision
      && profilesRef.current.some(candidate => remoteMachineProfileKey(candidate) === key);
    window.addEventListener("pagehide", retire);
    try {
      const leave = requestCatalogNavigationLeave(combined);
      if ((leave && !await leave) || !current()) return false;
      const needsConnection = activeProfileRef.current === undefined || remoteMachineProfileKey(activeProfileRef.current) !== key
        || connectionStateRef.current !== "connected";
      if (needsConnection) {
        // Verify the exact saved node and its authenticated catalog before giving
        // up the current connection. A failed probe cannot expose the local list.
        await loadMachineSnapshot(profile);
        if (!current()) return false;
      }
      const route = routeRef.current;
      const destination: AppRoute = route.kind === "tools" && route.profileId === profileId && route.extensionId
        ? route : { kind: "tools", profileId, tab };
      const destinationHash = appRouteHash(destination);
      if (hash !== destinationHash) {
        navigate(destination, { replace: true, signal: combined, isCurrent: current });
        if (appRouteHash(routeRef.current) !== destinationHash) return false;
        hash = destinationHash; locationHash = window.location.hash; navigationRevision = navigationRevisionRef.current;
      }
      if (needsConnection) {
        if (!await connectProfile(profile, undefined, current)) return false;
        generation = gatewayGenerationRef.current;
      }
      if (!current() || activeProfileRef.current === undefined
        || remoteMachineProfileKey(activeProfileRef.current) !== key || connectionStateRef.current !== "connected") return false;
      return true;
    } finally { window.removeEventListener("pagehide", retire); }
  }, [connectProfile, loadMachineSnapshot, navigate]);

  useEffect(() => {
    if (pane) return;
    const route = state.route;
    if (!state.ready || route.kind !== "tools" || !route.profileId || explicitDisconnectRef.current) return;
    const profile = profilesRef.current.find(candidate => candidate.id === route.profileId);
    if (profile && activeProfileRef.current && remoteMachineProfileKey(activeProfileRef.current) === remoteMachineProfileKey(profile)
      && ["connected", "connecting"].includes(connectionStateRef.current)) return;
    const abort = new AbortController();
    void openMachineCatalog(route.profileId, route.tab === "skills" ? "skills" : "extensions", abort.signal).catch(error => {
      if (!abort.signal.aborted) setState(current => ({ ...current, error: messageOf(error) }));
    });
    return () => abort.abort();
  }, [state.ready, state.route, state.navigationRevision, openMachineCatalog]);

  const beginMachineRouteHandoff = useCallback((publishPending: boolean) => {
    connectionLeaveRef.current?.abort();
    const intent = ++machineSwitchIntentRef.current;
    const source: MachineSessionRouteOwner = {
      hash: appRouteHash(routeRef.current), locationHash: window.location.hash, navigationRevision: navigationRevisionRef.current
    };
    const sourceRequest = navigationRequestRef.current;
    let destinationHash: string | undefined;
    let destinationRequest: number | undefined;
    let routed = false;
    const isCurrent = (): boolean => machineRouteHandoffRef.current === handoff && machineSwitchIntentRef.current === intent
      && appRouteHash(routeRef.current) === source.hash && navigationRevisionRef.current === source.navigationRevision
      && (navigationRequestRef.current === sourceRequest || navigationRequestRef.current === destinationRequest)
      && (window.location.hash === source.locationHash || window.location.hash === destinationHash);
    const finish = (): void => {
      if (machineRouteHandoffRef.current !== handoff) return;
      machineRouteHandoffRef.current = undefined;
      setState(current => current.machineRouteHandoffPending ? { ...current, machineRouteHandoffPending: false } : current);
    };
    const handoff = {
      isCurrent,
      open: (destination: AppRoute, isDestinationCurrent: () => boolean, settled?: () => void) => {
        if (!isCurrent()) { settled?.(); return; }
        destinationHash = appRouteHash(destination);
        destinationRequest = navigationRequestRef.current + 1;
        navigate(destination, { isCurrent: () => isCurrent() && isDestinationCurrent(), onSettled: () => { finish(); settled?.(); } });
        routed = true;
      },
      release: () => { if (!routed) finish(); }
    };
    machineRouteHandoffRef.current = handoff;
    if (publishPending) setState(current => current.machineRouteHandoffPending ? current : { ...current, machineRouteHandoffPending: true });
    return handoff;
  }, [navigate]);

  const switchMachine = useCallback(async (profileId: string): Promise<void> => {
    const handoff = beginMachineRouteHandoff(true);
    try {
      const profile = profilesRef.current.find((candidate) => candidate.id === profileId);
      if (profile === undefined) throw new Error("The selected machine is no longer saved on this client.");
      const connected = () => activeProfileRef.current?.id === profile.id
        && activeProfileRef.current.serverId === profile.serverId && connectionStateRef.current === "connected";
      if (!connected()) {
        await loadMachineSnapshot(profile);
        if (!handoff.isCurrent() || !await connectProfile(profile, undefined, handoff.isCurrent)) return;
      }
      handoff.open({ kind: "session", profileId }, connected);
    } finally {
      handoff.release();
    }
  }, [beginMachineRouteHandoff, connectProfile, loadMachineSnapshot]);

  const openMachineSchedules = useCallback(async (profileId: string, scheduleId?: string, serverId?: string): Promise<void> => {
    const profile = profilesRef.current.find(candidate => candidate.id === profileId);
    if (profile === undefined || (serverId !== undefined && profile.serverId !== serverId)) {
      throw new Error(translate(resolveLocalePreference(preferencesRef.current.locale, systemLocale), "connection.rememberedTargetUnavailable"));
    }
    const handoff = beginMachineRouteHandoff(true);
    try {
      const profileKey = remoteMachineProfileKey(profile);
      const current = (): boolean => handoff.isCurrent()
        && profilesRef.current.some(candidate => remoteMachineProfileKey(candidate) === profileKey);
      const connected = (): boolean => activeProfileRef.current !== undefined
        && remoteMachineProfileKey(activeProfileRef.current) === profileKey && connectionStateRef.current === "connected";
      if (!connected()) {
        await loadMachineSnapshot(profile);
        if (!current() || !await connectProfile(profile, undefined, current)) return;
      }
      if (!current() || !connected()) return;
      const destination: AppRoute = { kind: "schedules", profileId, serverId: profile.serverId,
        ...(scheduleId === undefined ? {} : { scheduleId }) };
      if (appRouteHash(routeRef.current) !== appRouteHash(destination)) handoff.open(destination, connected);
    } finally {
      handoff.release();
    }
  }, [beginMachineRouteHandoff, connectProfile, loadMachineSnapshot, systemLocale]);

  useEffect(() => {
    if (pane) return;
    const route = state.route;
    if (!state.ready || route.kind !== "schedules" || route.profileId === undefined || explicitDisconnectRef.current) return;
    if (activeProfileRef.current?.id === route.profileId
      && (route.serverId === undefined || activeProfileRef.current.serverId === route.serverId)
      && (connectionStateRef.current === "connecting" || connectionStateRef.current === "connected")) return;
    if (machineRouteHandoffRef.current?.isCurrent()) return;
    const revision = navigationRevisionRef.current;
    void openMachineSchedules(route.profileId, route.scheduleId, route.serverId).catch(error => {
      if (navigationRevisionRef.current === revision && routeRef.current === route) {
        setState(current => ({ ...current, error: messageOf(error) }));
      }
    });
  }, [openMachineSchedules, state.ready, state.route]);

  const openMachineSession = useCallback(async (
    profileId: string,
    sessionId: string,
    messageTarget?: MachineSessionMessageTarget,
    fromCommittedRoute = false
  ): Promise<void> => {
    const handoff = beginMachineRouteHandoff(!fromCommittedRoute);
    let sourceHandoffStarted = false;
    const isCurrentOwner = (): boolean => handoff.isCurrent() && (sourceHandoffStarted || (messageTarget?.isCurrent?.() ?? true));
    try {
      const profile = profilesRef.current.find((candidate) => candidate.id === profileId);
      if (profile === undefined) throw new Error("The selected machine is no longer saved on this client.");
      if (messageTarget?.serverId !== undefined && profile.serverId !== messageTarget.serverId) {
        throw new Error(translate(resolveLocalePreference(preferencesRef.current.locale, systemLocale), "nav.linkedTaskSourceUnavailable"));
      }
      const profileKey = remoteMachineProfileKey(profile);
      const snapshot = await loadMachineSnapshot(profile, true);
      if (!isCurrentOwner()) return;
      const partnerTask = messageTarget?.partnerTask;
      const original = snapshot.sessions.find(session => session.id === sessionId
        && (messageTarget?.expectedGeneration === undefined || session.generation === messageTarget.expectedGeneration)
        && (partnerTask === undefined || matchesPartnerSourceTask(session, partnerTask.row)));
      if (!original) throw new Error("This cached task no longer exists on the selected machine.");
      const matches = (session: SessionView): boolean => session.id === original.id && session.generation === original.generation
        && (partnerTask === undefined || matchesPartnerSourceTask(session, partnerTask.row));
      const active = activeProfileRef.current;
      if (!active || remoteMachineProfileKey(active) !== profileKey || connectionStateRef.current !== "connected") {
        // The selected live stream retires during our own authorized connection change.
        // After that boundary, the frozen saved profile and Session generation own continuation.
        sourceHandoffStarted = true;
        if (!await connectProfile(profile, undefined, isCurrentOwner)) return;
      }
      if (!isCurrentOwner()) return;
      if (!profilesRef.current.some(candidate => remoteMachineProfileKey(candidate) === profileKey)) return;
      if (!snapshotRef.current.sessions.some(matches)) throw new Error("The task disappeared while the selected machine was connecting.");
      if (messageTarget?.partnerId !== undefined) {
        const owner = gatewayRef.current;
        if (!owner) throw new Error("The original Partner connection is unavailable.");
        const partner = await owner.getPartner(messageTarget.partnerId);
        if (!isCurrentOwner() || gatewayRef.current !== owner || activeProfileRef.current?.id !== profile.id) return;
        if (partner.canonicalSessionId !== sessionId || !["active", "paused"].includes(partner.lifecycle)) {
          throw new Error("The Partner canonical task changed while connecting. Refresh before opening it.");
        }
      }
      if (partnerTask !== undefined) {
        const owner = gatewayRef.current, generation = gatewayGenerationRef.current;
        const api = owner?.partnerAutonomyApi?.(JSON.stringify([profileKey, generation]));
        if (!api) throw new Error("The original Partner task source is unavailable.");
        await confirmPartnerGlanceTask(api, partnerTask.partnerId, partnerTask.row, AbortSignal.timeout(30_000), partnerTask.revision);
        if (!isCurrentOwner() || gatewayRef.current !== owner || gatewayGenerationRef.current !== generation) return;
      }
      if (messageTarget?.files && messageTarget.files.sessionId !== sessionId) throw new Error("The requested task workspace changed.");
      const destination: AppRoute = messageTarget?.files ?? {
        kind: "session",
        profileId,
        sessionId,
        ...(messageTarget?.serverId === undefined ? {} : { serverId: messageTarget.serverId }),
        ...(messageTarget?.partnerId === undefined ? {} : { partnerId: messageTarget.partnerId }),
        ...(messageTarget?.openAtLatest ? { openAtLatest: true } : {}),
        ...(messageTarget?.messageId === undefined ? {} : { messageId: messageTarget.messageId }),
        ...(messageTarget?.messageEventId === undefined ? {} : { messageEventId: messageTarget.messageEventId })
      };
      handoff.open(destination, () => isCurrentOwner() && activeProfileRef.current !== undefined
        && remoteMachineProfileKey(activeProfileRef.current) === profileKey
        && connectionStateRef.current === "connected" && snapshotRef.current.sessions.some(matches));
    } finally {
      handoff.release();
    }
  }, [beginMachineRouteHandoff, connectProfile, loadMachineSnapshot, systemLocale]);

  const openSourcePartnerTask = useCallback(async (sourceKey: string, partnerId: string, revision: bigint,
    row: PartnerGlanceRow, signal: AbortSignal): Promise<void> => {
    const directory = partnerDirectoryRef.current!;
    const profile = directory.getProfile(sourceKey);
    const request = navigationRequestRef.current, location = window.location.hash;
    const current = () => !signal.aborted && navigationRequestRef.current === request && window.location.hash === location
      && profilesRef.current.some(candidate => partnerSourceKey(candidate) === sourceKey);
    const assistant = row.group?.assistant ? row.group : undefined;
    if (row.channel || !profile || !current() || row.creatorPartnerId !== (assistant ? undefined : partnerId)) return;
    const verified = await directory.readTasks(sourceKey, partnerId, revision, signal, assistant);
    if (!current()) return;
    if (!verified.rows.some(candidate => samePartnerGlanceTask(row, candidate))) throw new Error("The original Partner task changed.");
    await openMachineSession(profile.id, row.sessionId, { serverId: profile.serverId, expectedGeneration: row.generation,
      partnerTask: { partnerId, revision, row }, isCurrent: current });
  }, [openMachineSession]);

  const searchRemoteSessionMessages = useCallback(async (
    query: string,
    options: RemoteSessionMessageSearchOptions = {}
  ): Promise<readonly FederatedSessionMessageSearchOutcome[]> => {
    const normalizedQuery = query.trim();
    if (normalizedQuery === "") return [];
    throwIfRemoteSearchAborted(options.signal);

    const activeProfileId = activeProfileRef.current?.id;
    const connectedProfileIds = new Set([...remoteMachineGatewaysRef.current]
      .filter(([, binding]) => binding.connected && binding.gateway !== undefined)
      .map(([profileId]) => profileId));
    const profileIds = selectedReachableRemoteProfileIds(
      preferencesRef.current.machineSelection,
      profilesRef.current,
      activeProfileId,
      machinePresenceByProfileRef.current,
      connectedProfileIds
    );
    const profiles = new Map(profilesRef.current.map((profile) => [profile.id, profile] as const));
    const { projects, ...searchOptions } = options;
    const searches = profileIds.map(async (profileId): Promise<FederatedSessionMessageSearchOutcome | undefined> => {
      const profile = profiles.get(profileId);
      const binding = remoteMachineGatewaysRef.current.get(profileId);
      if (profile === undefined || binding?.gateway === undefined || binding.liveEpoch === undefined) return undefined;
      const routedOptions = remoteSessionMessageSearchOptionsForProfile(profileId, searchOptions, binding.profileKey);
      if (routedOptions === undefined || binding.profileKey !== remoteMachineProfileKey(profile)) return undefined;
      const projectIds = projects === "pinned" ? [] : projects?.filter(project => project.profileKey === binding.profileKey).map(project => project.projectId);
      const projectMembers = (ids: readonly string[]): ReadonlySet<string> => {
        if (binding.snapshot === undefined) return new Set();
        if (projects === "pinned") return pinnedNavigationSessionIds(binding.snapshot);
        const members = navigationProjectSessionIds(binding.snapshot);
        return new Set(ids.flatMap(id => members.get(id) ?? []));
      };
      const requestedMembers = projectIds === undefined ? undefined : projectMembers(projectIds);
      const sessionIds = requestedMembers === undefined ? undefined : (routedOptions.filters?.sessionIds ?? [...requestedMembers])
        .filter(sessionId => requestedMembers.has(sessionId));
      if (sessionIds?.length === 0) return undefined;
      const scopedOptions = sessionIds === undefined ? routedOptions : { ...routedOptions, filters: { ...routedOptions.filters, sessionIds } };
      const { gateway: remoteGateway, liveEpoch: epoch } = binding;
      const sourceGeneration = binding.snapshot?.generation;
      const authority = machineCacheAuthorityRef.current.get(profileId);
      const isCurrent = (): boolean => {
        const selection = preferencesRef.current.machineSelection;
        return !options.signal?.aborted
          && activeProfileRef.current?.id === activeProfileId
          && remoteMachineGatewaysRef.current.get(profileId) === binding
          && binding.gateway === remoteGateway && binding.connected
          && binding.liveEpoch === epoch && binding.snapshot?.generation === sourceGeneration
          && currentMachineCacheOwner(profile, authority) && !machineCacheRevoked(profile)
          && (selection === "all" || selection.includes(profileId))
          && machinePresenceByProfileRef.current[profileId] === "online";
      };
      if (!isCurrent()) return undefined;
      const source = { profileId, serverId: profile.serverId, epoch, isCurrent };
      try {
        const collected = await collectNavigationMessageMatches(remoteGateway, normalizedQuery, scopedOptions);
        if (projectIds === undefined || sessionIds === undefined) {
          return {
            ...source,
            status: "succeeded",
            matches: collected.matches,
            ...(collected.poolCapped ? { poolCapped: true } : {})
          };
        }
        const currentMembers = projectMembers(projectIds);
        const inScope = new Set(sessionIds);
        return {
          ...source,
          status: "succeeded",
          matches: collected.matches.filter(match => inScope.has(match.sessionId) && currentMembers.has(match.sessionId)),
          ...(collected.poolCapped ? { poolCapped: true } : {})
        };
      } catch {
        return { ...source, status: "failed" };
      }
    });
    const settled = await Promise.all(searches);
    throwIfRemoteSearchAborted(options.signal);
    return settled.flatMap((outcome) => outcome !== undefined && outcome.isCurrent() ? [outcome] : []);
  }, [currentMachineCacheOwner, machineCacheRevoked]);

  const requireRemoteMachineGateway = useCallback((profileId: string, sessionId?: string) => {
    if (!validSessionWindowId(profileId) || sessionId !== undefined && !validSessionWindowId(sessionId)) {
      throw new Error("Remote task identity is invalid.");
    }
    const profile = profilesRef.current.find((candidate) => candidate.id === profileId);
    const binding = remoteMachineGatewaysRef.current.get(profileId);
    const authority = machineCacheAuthorityRef.current.get(profileId);
    if (profile === undefined
      || binding === undefined
      || !binding.connected
      || binding.gateway === undefined
      || binding.liveEpoch === undefined
      || binding.profileKey !== remoteMachineProfileKey(profile)
      || !currentMachineCacheOwner(profile, authority)
      || machineCacheRevoked(profile)
      || machinePresenceByProfileRef.current[profileId] !== "online") {
      throw new Error("Remote task actions are unavailable while the node is offline.");
    }
    const { gateway: remoteGateway, epoch, liveEpoch } = binding;
    const isCurrent = (): boolean => remoteMachineGatewaysRef.current.get(profileId) === binding
      && binding.epoch === epoch
      && binding.liveEpoch === liveEpoch
      && binding.gateway === remoteGateway
      && binding.connected
      && binding.profileKey === remoteMachineProfileKey(profile)
      && currentMachineCacheOwner(profile, authority)
      && !machineCacheRevoked(profile)
      && machinePresenceByProfileRef.current[profileId] === "online";
    return { profile, binding, remoteGateway, liveEpoch, isCurrent };
  }, [currentMachineCacheOwner, machineCacheRevoked]);

  const syncRemoteMachineSessionState = useCallback((
    profile: ConnectionProfile,
    binding: NonNullable<ReturnType<typeof remoteMachineGatewaysRef.current.get>>,
    liveEpoch: number,
    sessionId: string,
    change: { readonly kind: "delete" } | { readonly kind: "patch"; readonly patch: Partial<Pick<SessionView, "name" | "pinned" | "archived">> }
  ): void => {
    if (binding.snapshot !== undefined) {
      if (change.kind === "delete") {
        if (binding.snapshot.sessions.some((session) => session.id === sessionId)) {
          binding.snapshot = {
            ...binding.snapshot,
            sessions: binding.snapshot.sessions.filter((session) => session.id !== sessionId)
          };
        }
      } else if (binding.snapshot.sessions.some((session) => session.id === sessionId)) {
        binding.snapshot = {
          ...binding.snapshot,
          sessions: binding.snapshot.sessions.map((session) =>
            session.id === sessionId ? { ...session, ...change.patch } : session
          )
        };
      }
    }
    let updatedCache: MachineCacheView | undefined;
    setState((value) => {
      const nextCaches = value.machineCaches.map((cache) => {
        if (cache.profileId !== profile.id || cache.serverId !== profile.serverId) return cache;
        if (!cache.sessions.some((session) => session.id === sessionId)) return cache;
        const nextSessions = change.kind === "delete"
          ? cache.sessions.filter((session) => session.id !== sessionId)
          : cache.sessions.map((session) => session.id === sessionId
            ? {
                ...session,
                ...(change.patch.name === undefined ? {} : { name: change.patch.name }),
                ...(change.patch.pinned === undefined ? {} : { pinned: change.patch.pinned }),
                ...(change.patch.archived === undefined ? {} : { archived: change.patch.archived })
              }
            : session);
        updatedCache = { ...cache, sessions: nextSessions };
        return updatedCache;
      });
      return {
        ...value,
        machineCaches: nextCaches,
        ...(binding.connected && binding.snapshot !== undefined ? {
          remoteMachineSnapshots: {
            ...(value.remoteMachineSnapshots ?? {}),
            [profile.id]: { profile, epoch: liveEpoch, snapshot: binding.snapshot }
          },
          nativeTaskStatusLiveSources: [
            ...(value.nativeTaskStatusLiveSources ?? []).filter((source) => source.profile.id !== profile.id),
            {
              profile,
              epoch: liveEpoch,
              snapshot: binding.snapshot,
              partners: binding.partners ?? [],
              artworkByPartnerId: binding.artworkByPartnerId ?? {}
            }
          ]
        } : {})
      };
    });
    if (updatedCache !== undefined) {
      void localRef.current?.saveMachineCache(updatedCache).catch(() => undefined);
    }
  }, []);

  const readRemoteSession = useCallback(async (
    profileId: string,
    sessionId: string,
    signal?: AbortSignal
  ): Promise<SessionView | undefined> => {
    throwIfRemoteSearchAborted(signal);
    const { binding, remoteGateway, isCurrent } = requireRemoteMachineGateway(profileId, sessionId);
    if (remoteGateway.getSession !== undefined) {
      const session = await remoteGateway.getSession(sessionId, signal);
      throwIfRemoteSearchAborted(signal);
      if (!isCurrent()) return undefined;
      return session;
    }
    return binding.snapshot?.sessions.find((session) => session.id === sessionId && !session.hidden);
  }, [requireRemoteMachineGateway]);

  const renameRemoteSession = useCallback(async (
    profileId: string,
    sessionId: string,
    name: string
  ): Promise<void> => {
    const trimmed = name.trim();
    if (trimmed === "") return;
    const { profile, binding, remoteGateway, liveEpoch, isCurrent } = requireRemoteMachineGateway(profileId, sessionId);
    await remoteGateway.renameSession(sessionId, trimmed);
    if (!isCurrent()) return;
    syncRemoteMachineSessionState(profile, binding, liveEpoch, sessionId, { kind: "patch", patch: { name: trimmed } });
  }, [requireRemoteMachineGateway, syncRemoteMachineSessionState]);

  const pinRemoteSession = useCallback(async (
    profileId: string,
    sessionId: string,
    pinned: boolean
  ): Promise<void> => {
    const { profile, binding, remoteGateway, liveEpoch, isCurrent } = requireRemoteMachineGateway(profileId, sessionId);
    await remoteGateway.pinSession(sessionId, pinned);
    if (!isCurrent()) return;
    syncRemoteMachineSessionState(profile, binding, liveEpoch, sessionId, { kind: "patch", patch: { pinned } });
  }, [requireRemoteMachineGateway, syncRemoteMachineSessionState]);

  const beginRemoteSessionRemoval = useCallback<BeginRemoteSessionRemoval>((original, task, action) => {
    const { profile, binding, remoteGateway, liveEpoch, isCurrent } = requireRemoteMachineGateway(original.profile.id, task.id);
    if (remoteMachineProfileKey(profile) !== remoteMachineProfileKey(original.profile)
      || profile.deviceId !== original.profile.deviceId || liveEpoch !== original.epoch) {
      throw new Error("The original task connection changed. Review it again.");
    }
    const current = () => isCurrent() ? binding.snapshot : undefined;
    return reviewRemoteSessionRemoval(original, task, action, remoteGateway, current, async (deleteNative, confirmation, validate) => {
      const archived = action === "archive";
      if (action === "delete") {
        if (!binding.deletions) throw new Error("The original task deletion cannot be tracked.");
        await binding.deletions.remove({ kind: "session", id: task.id, deleteNative }, validate);
      } else await remoteGateway.archiveSession(task.id, archived, confirmation);
      if (!current()) throw new Error("The original task connection changed. Review it again.");
      syncRemoteMachineSessionState(profile, binding, liveEpoch, task.id, action === "delete"
        ? { kind: "delete" } : { kind: "patch", patch: { archived } });
    });
  }, [requireRemoteMachineGateway, syncRemoteMachineSessionState]);

  const pendingRemoteInboxChoices = useRef(new Set<string>());
  const applyRemoteInboxChoice = useCallback(async (original: ConnectionProfile, source: InboxTaskSource, choice: RemoteInboxChoice): Promise<void> => {
    const task = source.session;
    const { profile, remoteGateway } = requireRemoteMachineGateway(original.id, task.id);
    const owner = remoteMachineProfileKey(profile);
    if (owner !== remoteMachineProfileKey(original) || profile.deviceId !== original.deviceId) throw new Error("The original inbox pairing changed.");
    const pending = pendingRemoteInboxChoices.current, key = JSON.stringify([owner, task.id, task.generation.toString()]);
    if (pending.has(key)) return;
    pending.add(key);
    try { await remoteGateway.applyRemoteInboxChoice(source, choice); }
    finally { pending.delete(key); }
  }, [requireRemoteMachineGateway]);

  const remoteInboxOperation = useCallback<NonNullable<AppController["remoteInboxOperation"]>>(async (original, operationId, intent, signal) => {
    signal.throwIfAborted();
    const { profile, remoteGateway, isCurrent } = requireRemoteMachineGateway(original.id, intent?.sessionId);
    if (remoteMachineProfileKey(profile) !== remoteMachineProfileKey(original) || profile.deviceId !== original.deviceId || !remoteGateway.offlineInboxOperation) {
      throw new Error("The original inbox pairing changed.");
    }
    const receipt = await remoteGateway.offlineInboxOperation(profile, operationId, intent, signal);
    if (!isCurrent()) throw new DOMException("The original inbox pairing changed.", "AbortError");
    return receipt;
  }, [requireRemoteMachineGateway]);

  useEffect(() => {
    if (pane) return;
    if (!state.ready || state.profiles.length === 0) return;
    void runMachineRefresh(false);
    const timer = window.setInterval(() => void runMachineRefresh(false), 30_000);
    return () => window.clearInterval(timer);
  }, [runMachineRefresh, state.profiles, state.ready]);

  useEffect(() => {
    if (pane) return;
    if (!state.ready || localRef.current === undefined) return;
    const selected = new Set(selectedMachineProfileIds(state.preferences.machineSelection, state.profiles));
    const nativeActivity = window.jokoDesktop?.capabilities.includes("native.taskStatus") === true;
    const schedulesRoute = state.route.kind === "schedules";
    const desired = new Map(state.profiles
      .filter((profile) => profile.id !== state.activeProfile?.id && (selected.has(profile.id) || nativeActivity || schedulesRoute))
      .map((profile) => [profile.id, profile] as const));
    for (const [profileId, binding] of remoteMachineGatewaysRef.current) {
      const profile = desired.get(profileId);
      if (profile !== undefined && binding.profileKey === remoteMachineProfileKey(profile)) continue;
      if (binding.retryTimer !== undefined) window.clearTimeout(binding.retryTimer);
      if (binding.activityTimer !== undefined) window.clearTimeout(binding.activityTimer);
      binding.stopDeletions?.();
      binding.gateway?.disconnect();
      remoteMachineGatewaysRef.current.delete(profileId);
      setState(value => ({
        ...value,
        remoteMachineSnapshots: omitRecordKey(value.remoteMachineSnapshots, profileId),
        nativeTaskStatusLiveSources: value.nativeTaskStatusLiveSources?.filter(source => source.profile.id !== profileId)
      }));
    }
    for (const profile of desired.values()) {
      if (remoteMachineGatewaysRef.current.has(profile.id) || machineCacheRevoked(profile)) continue;
      const blocked = machineFailureBackoffRef.current.get(profile.id);
      if (blocked?.retryAt === Infinity && blocked.profileKey === remoteMachineProfileKey(profile)) continue;
      const epoch = ++remoteMachineGatewayEpochRef.current;
      const cacheAuthority = machineCacheAuthorityRef.current.get(profile.id);
      const binding = {
        epoch,
        profileKey: remoteMachineProfileKey(profile),
        liveEpoch: undefined as number | undefined,
        gateway: undefined as OrchestratorGateway | undefined,
        connected: false,
        snapshot: undefined as AppSnapshot | undefined,
        partners: [] as NativeTaskStatusLiveSource["partners"],
        artworkByPartnerId: {} as Record<string, string>,
        failures: 0,
        retryTimer: undefined as number | undefined,
        activityTimer: undefined as number | undefined,
        deletions: undefined as ReturnType<typeof bindTaskDeletions> | undefined,
        stopDeletions: undefined as (() => void) | undefined
      };
      remoteMachineGatewaysRef.current.set(profile.id, binding);
      const current = (): boolean => {
        const registered = remoteMachineGatewaysRef.current.get(profile.id);
        return registered === binding
          && registered.epoch === epoch
          && registered.profileKey === binding.profileKey
          && currentMachineCacheOwner(profile, cacheAuthority);
      };
      let streamEpoch = epoch;
      const publishActivity = (): void => {
        if (!current()) return;
        binding.liveEpoch = binding.connected && binding.snapshot ? streamEpoch : undefined;
        if (binding.liveEpoch === undefined) {
          binding.stopDeletions?.();
          binding.stopDeletions = undefined;
          binding.deletions = undefined;
        }
        setState(value => current() ? ({
          ...value,
          remoteMachineSnapshots: binding.connected && binding.snapshot
            ? { ...(value.remoteMachineSnapshots ?? {}), [profile.id]: { profile, epoch: streamEpoch, snapshot: binding.snapshot } }
            : omitRecordKey(value.remoteMachineSnapshots, profile.id),
          nativeTaskStatusLiveSources: [
          ...(value.nativeTaskStatusLiveSources ?? []).filter(source => source.profile.id !== profile.id),
          ...(binding.connected && binding.snapshot ? [{ profile, epoch: streamEpoch, snapshot: binding.snapshot, partners: binding.partners,
            artworkByPartnerId: binding.artworkByPartnerId }] : [])
        ] }) : value);
      };
      let partnersPending = false, partnersDirty = false, partnersReadAt = 0;
      const artworkRequests = new Map<string, { readonly identity: string; readonly retryAt: number }>();
      const refreshActivityArtwork = (): void => {
        const gateway = binding.gateway;
        if (!gateway || !current() || !binding.connected) return;
        const wanted = binding.partners.filter(partner => typeof partner.avatar !== "string" && partner.canonicalSessionId
          && (partner.activity.unreadReplyCount > 0 || binding.snapshot?.sessions.some(session => session.id === partner.canonicalSessionId
            && ["running", "waiting", "retrying", "error"].includes(session.state)))).slice(0, 32);
        const keep = new Set(wanted.map(partner => partner.id));
        binding.artworkByPartnerId = Object.fromEntries(Object.entries(binding.artworkByPartnerId).filter(([id]) => keep.has(id)));
        for (const [id] of artworkRequests) if (!keep.has(id)) artworkRequests.delete(id);
        for (const partner of wanted) {
          if (typeof partner.avatar === "string") continue;
          const image = partner.avatar, identity = `${partner.revision}:${image.sha256}`, previous = artworkRequests.get(partner.id);
          if (previous?.identity === identity && (binding.artworkByPartnerId[partner.id] || previous.retryAt > Date.now())) continue;
          const { [partner.id]: _removed, ...remaining } = binding.artworkByPartnerId; binding.artworkByPartnerId = remaining;
          const activityEpoch = streamEpoch;
          const request = { identity, retryAt: Date.now() + 60_000 }; artworkRequests.set(partner.id, request);
          void gateway.readPartnerAvatar(partner.id, partner.revision, image, AbortSignal.timeout(8_000)).then(nativeTaskStatusAvatar).then(artwork => {
            if (!current() || !binding.connected || streamEpoch !== activityEpoch || binding.gateway !== gateway || artworkRequests.get(partner.id) !== request
              || !binding.partners.some(value => value.id === partner.id && value.revision === partner.revision
                && typeof value.avatar !== "string" && value.avatar.sha256 === image.sha256)) return;
            binding.artworkByPartnerId = { ...binding.artworkByPartnerId, [partner.id]: artwork }; publishActivity();
          }).catch(() => undefined);
        }
      };
      const refreshActivityPartners = async (): Promise<void> => {
        if (!nativeActivity || !current() || !binding.connected || !binding.gateway) return;
        if (partnersPending) { partnersDirty = true; return; }
        const delay = partnersReadAt + 1_000 - Date.now();
        if (delay > 0) {
          binding.activityTimer ??= window.setTimeout(() => { binding.activityTimer = undefined; void refreshActivityPartners(); }, delay);
          return;
        }
        partnersReadAt = Date.now();
        partnersPending = true;
        const gateway = binding.gateway, activityEpoch = streamEpoch;
        try {
          const result = await gateway.listPartners();
          if (!current() || !binding.connected || streamEpoch !== activityEpoch || binding.gateway !== gateway) return;
          binding.partners = result.partners; refreshActivityArtwork(); publishActivity();
        } catch { if (current() && streamEpoch === activityEpoch) { binding.partners = []; publishActivity(); } }
        finally { partnersPending = false; if (partnersDirty) { partnersDirty = false; void refreshActivityPartners(); } }
      };
      const scheduleRetry = (): void => {
        if (!current() || binding.retryTimer !== undefined) return;
        binding.failures += 1;
        binding.retryTimer = window.setTimeout(() => {
          binding.retryTimer = undefined;
          if (current()) void connectGateway();
        }, machineRetryDelayMs(profile.id, binding.failures));
      };
      const connectGateway = async (): Promise<void> => {
        const local = requireLocal(localRef.current);
        try {
          await local.loadEndpointTransport(profile);
          rememberEndpointTrust(profile);
          const identity = await probeOrchestratorOrigin(profile.origin);
          if (!current()) return;
          if (identity.serverId !== profile.serverId) {
            await local.deleteMachineCache(profile.id);
            if (!current()) return;
            binding.stopDeletions?.();
            binding.gateway?.disconnect();
            remoteMachineGatewaysRef.current.delete(profile.id);
            setState((value) => ({
              ...value,
              machineCaches: value.machineCaches.filter((cache) => cache.profileId !== profile.id),
              remoteMachineSnapshots: omitRecordKey(value.remoteMachineSnapshots, profile.id),
              nativeTaskStatusLiveSources: value.nativeTaskStatusLiveSources?.filter(source => source.profile.id !== profile.id),
              machinePresenceByProfile: { ...value.machinePresenceByProfile, [profile.id]: "identityMismatch" }
            }));
            return;
          }
          const authKey = await local.readAuthKey(profile);
          if (!current()) return;
          if (authKey === undefined) {
            await local.deleteMachineCache(profile.id);
            if (!current()) return;
            binding.stopDeletions?.();
            binding.gateway?.disconnect();
            remoteMachineGatewaysRef.current.delete(profile.id);
            setState((value) => ({
              ...value,
              machineCaches: value.machineCaches.filter((cache) => cache.profileId !== profile.id),
              remoteMachineSnapshots: omitRecordKey(value.remoteMachineSnapshots, profile.id),
              nativeTaskStatusLiveSources: value.nativeTaskStatusLiveSources?.filter(source => source.profile.id !== profile.id),
              machinePresenceByProfile: { ...value.machinePresenceByProfile, [profile.id]: "accessDenied" }
            }));
            return;
          }
          const gateway = createOrchestratorGateway(profile, authKey, {
            onState: (connectionState) => {
              if (!current() || binding.gateway !== gateway) return;
              if (connectionState === "connected") {
                binding.failures = 0;
                setState((value) => current() && binding.gateway === gateway ? ({ ...value, machinePresenceByProfile: { ...value.machinePresenceByProfile, [profile.id]: "online" } }) : value);
              } else if (connectionState === "offline") {
                setState((value) => current() && binding.gateway === gateway ? ({ ...value, machinePresenceByProfile: { ...value.machinePresenceByProfile, [profile.id]: "offline" } }) : value);
              }
            },
            onSnapshot: (snapshot) => {
              if (!current() || binding.gateway !== gateway) return;
              const cache = machineCacheFromSnapshot(profile, snapshot);
              setState((value) => current() && binding.gateway === gateway ? ({
                ...value,
                machineCaches: upsertMachineCache(value.machineCaches, cache),
                machinePresenceByProfile: { ...value.machinePresenceByProfile, [profile.id]: "online" }
              }) : value);
              void local.saveMachineCache(cache).catch(() => undefined);
            },
            onLiveSnapshot: (snapshot) => {
              if (!current() || binding.gateway !== gateway) return;
              if (snapshot && !binding.connected) streamEpoch = ++remoteMachineGatewayEpochRef.current;
              binding.connected = snapshot !== undefined;
              binding.snapshot = snapshot;
              if (!snapshot) { binding.partners = []; binding.artworkByPartnerId = {}; artworkRequests.clear(); }
              publishActivity();
              if (snapshot && !binding.deletions && gateway.readTaskDeletion) {
                const original = streamEpoch;
                binding.deletions = bindTaskDeletions(profile, local, {
                  deleteSession: (id, native, operationId) => gateway.deleteSession(id, native, operationId),
                  deleteSchedule: (id, disposition, operationId) => gateway.deleteSchedule(id, disposition, operationId),
                  read: gateway.readTaskDeletion.bind(gateway)
                }, () => {
                  if (!current() || binding.gateway !== gateway || binding.liveEpoch !== original || machineCacheRevoked(profile)) {
                    throw new Error("The original deletion connection changed.");
                  }
                });
                binding.stopDeletions = watchTaskDeletions(binding.deletions);
              }
              if (snapshot) void refreshActivityPartners();
            },
            onError: (error) => {
              if (!current() || binding.gateway !== gateway || !error.offline) return;
              binding.connected = false;
              publishActivity();
              setState((value) => current() && binding.gateway === gateway ? ({ ...value, machinePresenceByProfile: { ...value.machinePresenceByProfile, [profile.id]: "offline" } }) : value);
            },
            onAuthenticationInvalidated: async (error) => {
              if (!current() || binding.gateway !== gateway) return;
              binding.connected = false;
              publishActivity();
              const trustFailed = isEndpointTrustError(error);
              if (!trustFailed) {
                await revokeMachineCache(profile, local);
                return;
              }
              machineFailureBackoffRef.current.set(profile.id, { failures: 0, retryAt: Infinity, profileKey: remoteMachineProfileKey(profile) });
              await local.deleteMachineCache(profile.id);
              if (!current()) return;
              gateway.disconnect();
              remoteMachineGatewaysRef.current.delete(profile.id);
              setState((value) => ({
                ...value,
                machineCaches: value.machineCaches.filter((cache) => cache.profileId !== profile.id),
                remoteMachineSnapshots: omitRecordKey(value.remoteMachineSnapshots, profile.id),
                machinePresenceByProfile: { ...value.machinePresenceByProfile, [profile.id]: "identityMismatch" }
              }));
            }
          });
          binding.gateway = gateway;
          await gateway.connect();
          if (!current() || binding.gateway !== gateway) {
            gateway.disconnect();
            return;
          }
          binding.failures = 0;
        } catch (error) {
          if (!current()) return;
          binding.connected = false;
          publishActivity();
          binding.stopDeletions?.();
          binding.gateway?.disconnect();
          binding.gateway = undefined;
          if (isEndpointTrustError(error)) {
            machineFailureBackoffRef.current.set(profile.id, { failures: 0, retryAt: Infinity, profileKey: remoteMachineProfileKey(profile) });
            setState(value => ({ ...value, machinePresenceByProfile: { ...value.machinePresenceByProfile, [profile.id]: "identityMismatch" } }));
            return;
          }
          setState((value) => ({ ...value, machinePresenceByProfile: { ...value.machinePresenceByProfile, [profile.id]: "offline" } }));
          scheduleRetry();
        }
      };
      void connectGateway();
    }
  }, [currentMachineCacheOwner, machineCacheRevoked, revokeMachineCache, state.activeProfile?.id, state.preferences.machineSelection, state.profiles, state.ready, state.route.kind]);

  const taskLinkProfiles = state.route.kind === "session" && state.route.serverId !== undefined ? state.profiles : undefined;
  useEffect(() => {
    if (pane) return;
    const route = state.route;
    if (!state.ready || route.kind !== "session" || route.sessionId === undefined) return;
    if (route.backgroundExtensionId !== undefined) return;
    if (explicitDisconnectRef.current || machineRouteHandoffRef.current?.isCurrent()) return;
    const profileId = route.serverId === undefined ? route.profileId : taskLinkSourceProfileId(
      profilesRef.current.map(profile => ({ profileId: profile.id, serverId: profile.serverId })),
      activeProfileRef.current?.id, route.profileId, route.serverId);
    if (profileId === undefined) {
      if (route.serverId !== undefined) setState(current => ({ ...current, error: translate(current.effectiveLocale, "nav.linkedTaskSourceUnavailable") }));
      return;
    }
    if (activeProfileRef.current?.id === profileId && connectionStateRef.current === "connecting") return;
    if (activeProfileRef.current?.id === profileId
      && (route.serverId === undefined || activeProfileRef.current.serverId === route.serverId)
      && connectionStateRef.current === "connected"
      && snapshotRef.current.sessions.some((session) => session.id === route.sessionId)) return;
    const requestedHash = appRouteHash(route);
    const requestedNavigationRevision = state.navigationRevision ?? 0;
    void openMachineSession(profileId, route.sessionId, route, true).catch((error: unknown) => {
      if (appRouteHash(routeRef.current) !== requestedHash
        || navigationRevisionRef.current !== requestedNavigationRevision) return;
      setState((current) => ({ ...current, error: messageOf(error) }));
    });
  }, [openMachineSession, state.connectionState, state.machineRouteHandoffPending, state.navigationRevision, taskLinkProfiles, state.ready, state.route]);

  useEffect(() => {
    if (pane) return;
    const { route, navigationRevision, connectionGeneration } = state;
    const ownerGeneration = state.snapshot.generation, profileId = state.activeProfile?.id;
    const gateway = gatewayRef.current;
    if (route.kind !== "session" || route.backgroundExtensionId === undefined) {
      setState(current => current.extensionBackgroundTask === undefined ? current : { ...current, extensionBackgroundTask: undefined });
      return;
    }
    if (!state.ready || state.connectionState !== "connected" || gateway === undefined
      || route.sessionId === undefined || route.profileId === undefined || route.profileId !== profileId) return;

    // The Owner snapshot intentionally excludes hidden tasks. Re-read the exact
    // task on each authoritative refresh without adding it to that directory.
    const abort = new AbortController(), locationHash = window.location.hash;
    const current = () => !abort.signal.aborted && gatewayRef.current === gateway
      && connectionStateRef.current === "connected" && gatewayGenerationRef.current === connectionGeneration
      && activeProfileRef.current?.id === profileId && snapshotRef.current.generation === ownerGeneration
      && routeRef.current === route && navigationRevisionRef.current === navigationRevision && window.location.hash === locationHash;
    const publish = (view?: ExtensionBackgroundTaskView) => {
      if (!current()) return;
      setState(value => current() ? { ...value, extensionBackgroundTask: { route, navigationRevision, connectionGeneration, ownerGeneration, view } } : value);
    };
    void gateway.readExtensionBackgroundTask(route.backgroundExtensionId, route.sessionId, abort.signal)
      .then(view => publish(view), () => publish());
    return () => abort.abort();
  }, [ownerSnapshotLoad, state.activeProfile?.id, state.connectionGeneration, state.connectionState,
    state.navigationRevision, state.ready, state.route, state.snapshot.generation]);

  const refreshDiscoveredNodes = useCallback(async (): Promise<void> => {
    const generation = ++discoveryGenerationRef.current;
    discoveryAbortRef.current?.abort();
    const abort = new AbortController();
    discoveryAbortRef.current = abort;
    setState((current) => ({ ...current, discoveryState: "discovering", discoveryError: undefined }));
    try {
      const nodes = await collectDiscoveredOrchestratorNodes(abort.signal);
      if (discoveryGenerationRef.current !== generation) return;
      setState((current) => ({ ...current, discoveredNodes: nodes, discoveryState: "ready", discoveryError: undefined }));
    } catch (error) {
      if (discoveryGenerationRef.current !== generation || abort.signal.aborted) return;
      setState((current) => ({ ...current, discoveredNodes: [], discoveryState: "ready", discoveryError: messageOf(error) }));
    }
  }, []);

  useEffect(() => {
    if (pane) return;
    if (!state.ready || state.connectionState !== "disconnected") return;
    void refreshDiscoveredNodes();
  }, [refreshDiscoveredNodes, state.connectionState, state.ready]);

  const setAutomaticConnectionEnabled = useCallback(async (enabled: boolean): Promise<void> => {
    const preferenceIntent = ++automaticPreferenceIntentRef.current;
    if (!enabled) {
      startupAutoConnectRef.current = undefined;
      startupManagedLocalAutoPendingRef.current = false;
      await updatePreferences({ automaticConnectionTarget: undefined });
      return;
    }
    const profile = activeProfileRef.current;
    const gatewayGeneration = gatewayGenerationRef.current;
    if (profile === undefined || connectionStateRef.current !== "connected") {
      throw new Error("Connect to Joko before enabling automatic entry.");
    }
    const available = await automaticConnectionPersistenceAvailable();
    if (automaticPreferenceIntentRef.current !== preferenceIntent) return;
    if (!available) throw new Error("Automatic entry requires encrypted persistent credential storage.");
    if (gatewayGenerationRef.current !== gatewayGeneration
      || activeProfileRef.current?.id !== profile.id
      || connectionStateRef.current !== "connected") return;
    await updatePreferences({ automaticConnectionTarget: automaticConnectionTargetForProfile(profile) });
  }, [updatePreferences]);

  const cancelAutomaticConnectionAttempt = useCallback((): void => {
    startupAutoConnectRef.current = undefined;
    startupManagedLocalAutoPendingRef.current = false;
  }, []);

  const gateway = useCallback((): OrchestratorGateway => {
    if (paneRef.current && !paneRef.current.binding.isCurrent()) throw new Error("The original Partner connection changed.");
    const value = gatewayRef.current;
    if (value === undefined) throw new Error("Connect to Joko before performing this action.");
    return value;
  }, []);

  const readTaskProviderGroupUsage = useCallback<NonNullable<AppController["readTaskProviderGroupUsage"]>>(
    (sessionId, generation, signal) => gateway().readTaskProviderGroupUsage?.(sessionId, generation, signal) ?? Promise.resolve(undefined),
    [gateway]
  );

  const finishDeviceRevocation = useCallback(async (deviceId: string): Promise<void> => {
    if (automaticConnectionTargetMatchesDevice(preferencesRef.current.automaticConnectionTarget, deviceId, state.profiles)) {
      automaticPreferenceIntentRef.current += 1;
      await updatePreferences({ automaticConnectionTarget: undefined });
    }
  }, [state.profiles, updatePreferences]);
  const taskActivity = useCallback(() => {
    const port = gateway().taskActivity?.();
    const profile = activeProfileRef.current;
    return port && { ...port, ...(profile && { archiveDrafts: localRef.current?.taskArchiveDrafts(profile) }),
      revoke: async (deviceId: string) => { await port.revoke(deviceId); await finishDeviceRevocation(deviceId); } };
  }, [gateway, finishDeviceRevocation]);
  const revokeDevice = useCallback(async (deviceId: string): Promise<void> => {
    await gateway().revokeDevice(deviceId); await finishDeviceRevocation(deviceId);
  }, [gateway, finishDeviceRevocation]);

  const logoutConnection = useCallback(async (connectionId: string): Promise<void> => {
    await gateway().logoutConnection(connectionId);
    if (automaticConnectionTargetMatchesProfile(preferencesRef.current.automaticConnectionTarget, connectionId, state.profiles)) {
      automaticPreferenceIntentRef.current += 1;
      await updatePreferences({ automaticConnectionTarget: undefined });
    }
  }, [gateway, state.profiles, updatePreferences]);

  const probeRuntimeActivity = useCallback((): Promise<boolean> => {
    const local = requireLocal(localRef.current);
    return probeDesktopManagedRuntimeActivity({
      getManagedStatus: readDesktopManagedOrchestratorStatus,
      probeOrigin: (origin) => probeOrchestratorOrigin(origin),
      readAuthKey: (profile) => local.readAuthKey(profile),
      probeRuntime: (origin, authKey) => probeOrchestratorRuntimeActivityAt(origin, authKey)
    });
  }, []);

  const artifactGateway = gatewayRef.current;
  const queueApi = useMemo(() => {
    const original = () => { if (artifactGateway === undefined) throw new Error("Connect to Joko before changing queued input."); return artifactGateway; };
    return {
      cancelQueueItem: (...args: Parameters<AppController["cancelQueueItem"]>) => original().cancelQueueItem(...args),
      setQueueItemHold: (...args: Parameters<AppController["setQueueItemHold"]>) => original().setQueueItemHold(...args),
      setQueueItemEditLock: (...args: Parameters<AppController["setQueueItemEditLock"]>) => original().setQueueItemEditLock(...args),
      setQueueInteractionLock: (...args: Parameters<AppController["setQueueInteractionLock"]>) => original().setQueueInteractionLock(...args),
      editQueueItem: (...args: Parameters<AppController["editQueueItem"]>) => original().editQueueItem(...args),
      reorderQueueItem: (...args: Parameters<AppController["reorderQueueItem"]>) => original().reorderQueueItem(...args),
      captureNativeSteerRunId: (sessionId: string) => artifactGateway?.captureNativeSteerRunId(sessionId),
      steerQueueItemNow: (...args: Parameters<AppController["steerQueueItemNow"]>) => original().steerQueueItemNow(...args),
      pauseQueue: (...args: Parameters<AppController["pauseQueue"]>) => original().pauseQueue(...args),
      resumeQueue: (...args: Parameters<AppController["resumeQueue"]>) => original().resumeQueue(...args)
    };
  }, [artifactGateway]);
  const linkGatewayGeneration = gatewayGenerationRef.current;
  const portableImportApi = useMemo(() => bindPortableSessionImportApi(artifactGateway, () =>
    artifactGateway !== undefined && gatewayRef.current === artifactGateway
      && gatewayGenerationRef.current === linkGatewayGeneration && connectionStateRef.current === "connected"
  ), [artifactGateway, linkGatewayGeneration]);
  const taskCopy = useMemo<TaskCopyApi | undefined>(() => {
    const profile = state.activeProfile;
    if (!profile || state.connectionState !== "connected" || state.sessionAccess !== undefined || !artifactGateway?.taskCopyChannel) return undefined;
    const sourceGateway = artifactGateway;
    const sourceKey = remoteMachineProfileKey(profile);
    const machines = state.profiles.filter(candidate => candidate.serverId !== profile.serverId && !machineCacheRevoked(candidate));
    if (!machines.length) return undefined;
    const assertSource = () => {
      const selected = activeProfileRef.current;
      if (gatewayRef.current !== artifactGateway || gatewayGenerationRef.current !== linkGatewayGeneration
        || connectionStateRef.current !== "connected" || !selected || remoteMachineProfileKey(selected) !== sourceKey) {
        throw new Error("The original task copy connection changed.");
      }
    };
    const assertTask = (session: Pick<import("./model.js").SessionView, "id" | "generation">) => {
      assertSource();
      const snapshot = snapshotRef.current;
      const task = snapshot.sessions.find(candidate => candidate.id === session.id && candidate.generation === session.generation);
      if (!task || !taskCopySourceSupported(task, snapshot)) throw new Error("The original task or its workspace is no longer available for copying.");
    };
    async function withDestination<T>(selection: TaskCopySelection, signal: AbortSignal,
      action: (source: TaskCopyChannel, destination: TaskCopyChannel, current: () => void) => Promise<T>): Promise<T> {
      const target = selection.profile;
      const authority = machineCacheAuthorityRef.current.get(target.id);
      const source = sourceGateway.taskCopyChannel!(signal);
      const current = () => {
        source.signal.throwIfAborted();
        assertSource();
        if (profile?.serverId === target.serverId || !currentMachineCacheOwner(target, authority) || machineCacheRevoked(target)) {
          throw new Error("The selected destination node is no longer paired.");
        }
      };
      current();
      const local = requireLocal(localRef.current);
      await local.loadEndpointTransport(target);
      current();
      rememberEndpointTrust(target);
      const identity = await probeOrchestratorOrigin(target.origin, AbortSignal.any([source.signal, AbortSignal.timeout(15_000)]));
      current();
      if (identity.serverId !== target.serverId) throw new Error("The selected address belongs to a different Joko node.");
      const authKey = await local.readAuthKey(target);
      current();
      if (authKey === undefined) throw new Error("The destination's saved connection is unavailable. Pair it again.");
      const gateway = createOrchestratorGateway(target, authKey, {});
      const stop = () => gateway.disconnect();
      source.signal.addEventListener("abort", stop, { once: true });
      try {
        await gateway.connect({ snapshotOnly: true });
        current();
        return await action(source, gateway.taskCopyChannel!(source.signal), current);
      } finally {
        source.signal.removeEventListener("abort", stop);
        gateway.disconnect();
      }
    }
    return {
      owner: JSON.stringify([sourceKey, linkGatewayGeneration]),
      machines,
      async loadDestination(profileId, task, signal) {
        assertTask(task);
        const target = machines.find(candidate => candidate.id === profileId);
        if (!target) throw new Error("Choose a saved destination node.");
        const [snapshot, pending] = await Promise.all([
          loadMachineSnapshot(target), pendingTaskCopy(sourceGateway.taskCopyChannel!(signal), task.id, target)
        ]);
        signal.throwIfAborted();
        assertTask(task);
        return { ...taskCopyDestination(target, snapshot, task), ...(pending && { pending }) };
      },
      async copy(selection, task, operationId, signal, onPhase, onProgress) {
        assertSource();
        return withDestination(selection, signal, (source, destination, assertCurrent) => copyPortableTask({
          operationId, source: task, selection, sourceProfile: profile, sourceChannel: source, destination, assertCurrent, onPhase,
          ...(onProgress === undefined ? {} : { onProgress }),
          assertTask: () => assertTask(task),
          cancelSource: (grant) => {
            try {
              const channel = artifactGateway.taskCopyChannel!(AbortSignal.timeout(10_000));
              void channel.portable.cancelPortableTaskCopy({ operationId, transferId: grant.transferId }, { signal: channel.signal }).catch(() => undefined);
            } catch { /* The original source grant also expires automatically. */ }
          }
        }));
      },
      async receipt(selection, operationId, signal) {
        return withDestination(selection, signal, async (_source, destination, current) => {
          const result = await destination.portable.getPortableTaskCopyReceipt({ operationId }, { signal: destination.signal, timeoutMs: 15_000 });
          current();
          return taskCopyLookup(operationId, result);
        });
      },
      async acknowledge(selection, sessionId, operationId, signal) {
        assertSource();
        const source = sourceGateway.taskCopyChannel!(signal);
        await source.portable.acknowledgeOutgoingTaskCopy({
          sessionId, destinationServerId: selection.profile.serverId, operationId
        }, { signal: source.signal, timeoutMs: 15_000 });
        assertSource();
      },
      async cancel(selection, operationId, signal) {
        return withDestination(selection, signal, (_source, destination, assertCurrent) => cancelPortableTaskImport({
          operationId, destination, assertCurrent
        }));
      }
    };
  }, [state.activeProfile, state.connectionState, state.profiles, state.sessionAccess, artifactGateway, linkGatewayGeneration,
    currentMachineCacheOwner, loadMachineSnapshot, machineCacheRevoked]);
  const catalogGateway = useCallback((): OrchestratorGateway => {
    if (paneRef.current && !paneRef.current.binding.isCurrent()) throw new Error("The original Partner connection changed.");
    if (artifactGateway === undefined || gatewayRef.current !== artifactGateway
      || gatewayGenerationRef.current !== linkGatewayGeneration || connectionStateRef.current !== "connected") {
      throw new Error("The catalog node connection is no longer current.");
    }
    return artifactGateway;
  }, [artifactGateway, linkGatewayGeneration]);
  const taskGateway = useCallback((): OrchestratorGateway => {
    if (paneRef.current && !paneRef.current.binding.isCurrent()) throw new Error("The original Partner connection changed.");
    if (artifactGateway === undefined || gatewayRef.current !== artifactGateway
      || gatewayGenerationRef.current !== linkGatewayGeneration || connectionStateRef.current !== "connected") {
      throw new Error("The original task connection is no longer current.");
    }
    return artifactGateway;
  }, [artifactGateway, linkGatewayGeneration]);
  const memoryTidy = useMemo<MemoryTidyApi | undefined>(() => {
    const profile = state.activeProfile, client = artifactGateway;
    if (!profile || state.connectionState !== "connected" || !client?.readMemoryTidyStatus || !client.setMemoryTidyCadence || !client.runGlobalMemoryTidy
      || !client.readSetupSettingsOperation || !localRef.current) return;
    const local = localRef.current, owner = remoteMachineProfileKey(profile);
    const current = () => {
      catalogGateway();
      if (!activeProfileRef.current || remoteMachineProfileKey(activeProfileRef.current) !== owner) throw new Error("The original memory tidy node changed.");
    };
    return { owner: JSON.stringify([owner, linkGatewayGeneration]),
      pending: async () => { current(); const saved = await local.memoryTidyOperation(profile, "read"); current(); return saved; },
      set: async cadence => { current(); await client.setMemoryTidyCadence!(cadence); current(); },
      status: async signal => { current(); const value = await client.readMemoryTidyStatus!(signal); current(); return value; },
      run: async (checkOnly, signal) => {
        current();
        const id = await local.memoryTidyOperation(profile, checkOnly ? "read" : "claim", checkOnly ? undefined : randomUuid());
        current();
        if (!id) return { state: "missing" };
        let operation;
        try { operation = await client.readSetupSettingsOperation!(id, signal); }
        catch (error) { if (ConnectError.from(error).code !== Code.NotFound) throw error; }
        current(); signal.throwIfAborted();
        if (!operation && !checkOnly) operation = await client.runGlobalMemoryTidy!(id, signal);
        current(); signal.throwIfAborted();
        if (!operation) return { state: "missing" };
        const receipt = memoryTidyReceipt(id, profile.id, operation);
        if (receipt.state !== "running") await local.memoryTidyOperation(profile, "finish", id);
        current();
        if (receipt.state === "failed") throw new Error(receipt.error || "Memory tidy could not finish.");
        return receipt;
      } };
  }, [artifactGateway, catalogGateway, linkGatewayGeneration, state.activeProfile, state.connectionState]);
  const [setupSshSelection, setSetupSshSelection] = useState<{ owner: string; generation: number; selection: ReviewedSetupSshHost }>();
  const finishSetupSshHost = useCallback((selection: ReviewedSetupSshHost) => {
    setSetupSshSelection(current => current?.selection === selection ? undefined : current);
  }, []);
  const withPairedSource = useCallback(async <T,>(source: ConnectionProfile, requestSignal: AbortSignal,
    assertCurrent: () => void, read: (remote: OrchestratorGateway) => Promise<T>) => {
    const local = requireLocal(localRef.current);
    const current = () => { requestSignal.throwIfAborted(); assertCurrent(); };
    current(); await local.loadEndpointTransport(source); current();
    rememberEndpointTrust(source);
    const identity = await probeOrchestratorOrigin(source.origin, AbortSignal.any([requestSignal, AbortSignal.timeout(15_000)]));
    current();
    if (identity.serverId !== source.serverId) throw new Error("The selected address belongs to a different node.");
    const key = await local.readAuthKey(source); current();
    if (!key) throw new Error("Pair the source node again to read its settings.");
    const remote = createOrchestratorGateway(source, key, {});
    try {
      const value = await read(remote);
      current(); return value;
    } catch (error) {
      current();
      if (isUnauthenticatedError(error)) await revokeMachineCache(source, local);
      throw error;
    } finally { remote.disconnect(); }
  }, [revokeMachineCache]);

  const pairedSsh = useMemo<import("./paired-device-ssh.js").PairedSshApi | undefined>(() => {
    const destination = state.activeProfile;
    if (!destination?.managedLocal || state.sessionAccess || state.connectionState !== "connected"
      || !artifactGateway || !window.jokoDesktop?.prepareDeviceSshIdentity) return undefined;
    const owner = remoteMachineProfileKey(destination);
    const sources = state.profiles.filter(profile => !profile.managedLocal && profile.serverId !== destination.serverId
      && !machineCacheRevoked(profile));
    if (!sources.length) return undefined;
    return {
      sources, localDeviceId: destination.deviceId,
      open(sourceId, signal) {
        const source = sources.find(item => item.id === sourceId);
        if (!source) throw new Error("Choose a paired computer.");
        const authority = machineCacheAuthorityRef.current.get(source.id);
        const assertCurrent = () => {
          signal.throwIfAborted();
          catalogGateway();
          if (!activeProfileRef.current?.managedLocal || remoteMachineProfileKey(activeProfileRef.current) !== owner
            || !currentMachineCacheOwner(source, authority) || machineCacheRevoked(source)) {
            throw new Error("The paired SSH connection changed.");
          }
        };
        assertCurrent();
        return {
          source, assertCurrent,
          tunnel: source.endpointPublicKey && (!source.transportKind || source.transportKind === "https")
            ? (grant, pin) => withPairedSource(source, signal, assertCurrent, async remote => {
              if (!remote.deviceSshTunnel) return undefined;
              try { return await remote.deviceSshTunnel(grant, pin, signal); }
              catch (error) {
                if (ConnectError.from(error).code === Code.Unimplemented) return undefined;
                throw error;
              }
            }) : undefined,
          request: (target, change) => withPairedSource(source, signal, assertCurrent, async remote => {
            if (!remote.deviceSshGrant) throw new Error("The paired node does not support device SSH.");
            return remote.deviceSshGrant(target, signal, change);
          })
        };
      }
    };
  }, [state.activeProfile, state.connectionState, state.profiles, state.sessionAccess, artifactGateway, catalogGateway,
    machineCacheRevoked, currentMachineCacheOwner, withPairedSource]);
  const setupMigration = useMemo<SetupMigrationApi | undefined>(() => {
    const destination = state.activeProfile;
    if (!destination || state.sessionAccess || state.connectionState !== "connected" || !state.snapshot.settings.setupOverrides
      || !artifactGateway?.applySetupSettingsGroup || !artifactGateway.readSetupSettingsOperation) return undefined;
    const owner = remoteMachineProfileKey(destination);
    const local = requireLocal(localRef.current);
    const assertDestination = () => {
      catalogGateway();
      if (!activeProfileRef.current || remoteMachineProfileKey(activeProfileRef.current) !== owner) throw new Error("The destination connection changed.");
    };
    const sources = state.profiles.filter((source, i, all) => source.serverId !== destination.serverId && !machineCacheRevoked(source)
      && all.findIndex(candidate => candidate.serverId === source.serverId && !machineCacheRevoked(candidate)) === i);
    const check = async (original: SetupGroupOperation, signal: AbortSignal, retry = false) => {
      assertDestination();
      if (!(await local.pendingSetupSettingsGroups(destination)).some(record => record.groupId === original.groupId && record.operationId === original.operationId)) {
        throw new Error("The original settings operation is no longer pending.");
      }
      assertDestination();
      let operation;
      try { operation = await artifactGateway.readSetupSettingsOperation!(original.operationId, signal); }
      catch (error) {
        assertDestination(); signal.throwIfAborted();
        if (ConnectError.from(error).code === Code.NotFound) return { state: "missing" } as const;
        throw error;
      }
      assertDestination(); signal.throwIfAborted();
      let receipt = setupGroupReceipt(destination.id, original, operation);
      if (retry && receipt.state === "pending" && operation && isDesktopSetupGroupId(original.groupId)
        && artifactGateway.retryDesktopSetupOperation) {
        operation = await artifactGateway.retryDesktopSetupOperation(operation, signal);
        assertDestination(); signal.throwIfAborted();
        receipt = setupGroupReceipt(destination.id, original, operation);
      }
      if (receipt.state !== "pending") await local.finishSetupSettingsGroup(destination, original);
      return receipt;
    };
    const skillOperations = artifactGateway.submitSetupSkill && artifactGateway.readSetupGlobalSkills ? createSetupSkillOperations({
      connectionId: destination.id, current: assertDestination, pending: () => local.pendingSetupSkills(destination),
      claim: row => local.writeSetupSkillOperation(destination, row, "claim"), finish: row => local.writeSetupSkillOperation(destination, row, "finish"),
      read: (id, signal) => artifactGateway.readSetupSettingsOperation!(id, signal), submit: (row, signal) => artifactGateway.submitSetupSkill!(row, signal)
    }) : undefined;
    const extensionOperations = artifactGateway.submitSetupExtension && artifactGateway.readSetupExtensionPackages ? createSetupExtensionOperations({
      connectionId: destination.id, current: assertDestination, pending: () => local.pendingSetupExtensions(destination),
      claim: row => local.writeSetupExtensionOperation(destination, row, "claim"), finish: row => local.writeSetupExtensionOperation(destination, row, "finish"),
      read: (id, signal) => artifactGateway.readSetupSettingsOperation!(id, signal), submit: (row, signal) => artifactGateway.submitSetupExtension!(row, signal)
    }) : undefined;
    const gitOperations = artifactGateway.submitSetupGitSource && artifactGateway.readSetupGitSource ? createSetupGitOperations({
      connectionId: destination.id, current: assertDestination, pending: () => local.pendingSetupGitSources(destination),
      claim: row => local.writeSetupGitSource(destination, row, "claim"), finish: row => local.writeSetupGitSource(destination, row, "finish"),
      read: (id, signal) => artifactGateway.readSetupSettingsOperation!(id, signal), submit: (row, signal) => artifactGateway.submitSetupGitSource!(row, signal)
    }) : undefined;
    const mcpOperations = artifactGateway.submitSetupMcp && artifactGateway.readSetupMcpIds ? createSetupMcpOperations({
      connectionId: destination.id, current: assertDestination, pending: () => local.pendingSetupMcpServers(destination),
      claim: row => local.writeSetupMcpServer(destination, row, "claim"), finish: row => local.writeSetupMcpServer(destination, row, "finish"),
      read: (id, signal) => artifactGateway.readSetupSettingsOperation!(id, signal), submit: (row, signal) => artifactGateway.submitSetupMcp!(row, signal)
    }) : undefined;
    const providerOperations = artifactGateway.submitSetupProvider && artifactGateway.readSetupProviderDestination ? createSetupProviderOperations({
      connectionId: destination.id, current: assertDestination, pending: () => local.pendingSetupProviders(destination),
      claim: row => local.writeSetupProvider(destination, row, "claim"), finish: row => local.writeSetupProvider(destination, row, "finish"),
      read: (id, signal) => artifactGateway.readSetupSettingsOperation!(id, signal), submit: (row, signal) => artifactGateway.submitSetupProvider!(row, signal)
    }) : undefined;
    const api: SetupMigrationApi = { owner: JSON.stringify([owner, linkGatewayGeneration]), destination, sources, check, skillOperations, extensionOperations, gitOperations, mcpOperations, providerOperations,
      mcpCredentialReviews: destination.managedLocal && artifactGateway.listSetupMcpCredentialReviews && artifactGateway.resolveSetupMcpCredentialReview
        ? setupCredentialReviews(assertDestination, {
          list: signal => artifactGateway.listSetupMcpCredentialReviews!(signal),
          decide: (id, approve, signal) => artifactGateway.resolveSetupMcpCredentialReview!(id, approve, signal)
        }) : undefined,
      providerCredentialReviews: destination.managedLocal && artifactGateway.listSetupProviderCredentialReviews && artifactGateway.resolveSetupProviderCredentialReview
        ? setupCredentialReviews(assertDestination, {
          list: signal => artifactGateway.listSetupProviderCredentialReviews!(signal),
          decide: (id, approve, signal) => artifactGateway.resolveSetupProviderCredentialReview!(id, approve, signal)
        }) : undefined,
      builtinCredentialReviews: destination.managedLocal && artifactGateway.listSetupBuiltinCredentialReviews && artifactGateway.resolveSetupBuiltinCredentialReview
        ? setupCredentialReviews(assertDestination, {
          list: signal => artifactGateway.listSetupBuiltinCredentialReviews!(signal),
          decide: (id, approve, signal) => artifactGateway.resolveSetupBuiltinCredentialReview!(id, approve, signal)
        }) : undefined,
      pluginCredentialReviews: destination.managedLocal && artifactGateway.listSetupPluginCredentialReviews && artifactGateway.resolveSetupPluginCredentialReview
        ? setupCredentialReviews(assertDestination, {
          list: signal => artifactGateway.listSetupPluginCredentialReviews!(signal),
          decide: (id, approve, signal) => artifactGateway.resolveSetupPluginCredentialReview!(id, approve, signal)
        }) : undefined,
      readCredentialImportReceipts: destination.managedLocal && (artifactGateway.listSetupMcpCredentialReceipts
        || artifactGateway.listSetupProviderCredentialReceipts || artifactGateway.listSetupBuiltinCredentialReceipts || artifactGateway.listSetupPluginCredentialReceipts)
        ? signal => setupCredentialReceipts(signal, assertDestination, () => artifactGateway.listSetupMcpCredentialReceipts?.(signal),
          () => artifactGateway.listSetupProviderCredentialReceipts?.(signal), () => artifactGateway.listSetupBuiltinCredentialReceipts?.(signal),
          () => artifactGateway.listSetupPluginCredentialReceipts?.(signal)) : undefined,
      resumeCredentialImport: destination.managedLocal && artifactGateway.resumeSetupCredentialTransfer ? async ({ kind, receipt }, signal) => {
        assertDestination(); signal.throwIfAborted();
        const resumed = await artifactGateway.resumeSetupCredentialTransfer!(kind, receipt.transferId, signal);
        assertDestination(); signal.throwIfAborted();
        if (!resumed || resumed.transferId !== receipt.transferId || resumed.sourceServerId !== receipt.sourceServerId || resumed.itemId !== receipt.itemId
          || resumed.displayName !== receipt.displayName) throw new Error("The confirmed credential transfer does not match the receiving record.");
      } : undefined,
      retryDesktop: (original, signal) => check(original, signal, true),
      openSshSettings: () => { assertDestination(); navigate({ kind: "settings" }, { exactHash: "#/settings/connections/remoteHosts" }); },
      openExtensionSetup: extensionId => {
        assertDestination();
        navigate({ kind: "tools", profileId: destination.id, tab: "extensions", extensionId });
      },
      openCredentialSettings: section => { assertDestination(); navigate({ kind: "settings" }, { exactHash: `#/settings/${section}` }); },
      openLocalPermissionSettings: item => {
        assertDestination();
        if (item === "remoteDesktop" && (!destination.managedLocal || !desktopRemoteDesktopApi())) return;
        navigate({ kind: "settings" }, { exactHash: item === "remoteDesktop" ? "#/settings/connections/remoteDesktop" : "#/settings/automation" });
      },
      firstPreview: state.setupEntryGeneration !== linkGatewayGeneration ? undefined : async (signal, visible) => {
        const current = () => { signal.throwIfAborted(); assertDestination(); };
        current();
        if (!sources.length || !visible() || await local.hasSeenSetupPreview(destination) || (await local.pendingSetupSettingsGroups(destination)).length
          || (await skillOperations?.pending())?.length
          || (await extensionOperations?.pending())?.length
          || (await gitOperations?.pending())?.length
          || (await mcpOperations?.pending())?.length
          || (await providerOperations?.pending())?.length
          || !await artifactGateway.inspectSetupDestination?.(signal)) return;
        const preview = await firstPortablePreview(api, signal, current, id => state.machinePresenceByProfile[id] === "offline");
        current();
        if (!preview || !await artifactGateway.inspectSetupDestination?.(signal) || !await local.claimSetupPreview(destination, () => {
          current(); return visible();
        })) return;
        current();
        return preview;
      },
      pending: async () => { assertDestination(); const rows = await local.pendingSetupSettingsGroups(destination); assertDestination(); return rows; },
      async preview(id, signal, requireSetupItems = false) {
        const source = sources.find(item => item.id === id);
        if (!source) throw new Error("Choose a paired source node.");
        const authority = machineCacheAuthorityRef.current.get(id);
        const assertCurrent = () => {
          assertDestination();
          if (!currentMachineCacheOwner(source, authority) || machineCacheRevoked(source)) throw new Error("The selected source connection changed.");
        };
        const fromSource = <T,>(requestSignal: AbortSignal, read: (remote: OrchestratorGateway) => Promise<T>) =>
          withPairedSource(source, requestSignal, assertCurrent, read);
        const readSource = (requestSignal: AbortSignal, inspect = false) => fromSource(requestSignal, async remote => {
          const value = await remote.readSetupOverrides!(requestSignal, inspect);
          if (!value) throw new Error("The source node does not support portable settings.");
          return value;
        });
        const readSourceSkills = (requestSignal: AbortSignal) => fromSource(requestSignal, async remote => remote.readSetupGlobalSkills?.(requestSignal));
        const incoming = await readSource(signal, requireSetupItems); assertCurrent();
        const snapshot = snapshotRef.current;
        const remoteDesktopOnThisComputer = destination.managedLocal === true && desktopRemoteDesktopApi() !== undefined;
        let destinationOverrides = snapshot.settings.setupOverrides;
        if ((hasDesktopSetupSettings(incoming)
          || incoming.remoteDesktopEnabled === true && remoteDesktopOnThisComputer
          || incoming.modelCatalogOverrides?.localModels || incoming.modelCatalogOverrides?.baseModels
          || incoming.credentialHints?.nativeProviders.length || incoming.credentialHints?.messagingChannels.length
          || incoming.credentialHints?.builtinCredentials?.length || incoming.credentialHints?.pluginCredentials?.length
          || incoming.pluginConcurrency?.entries.length
          || incoming.pluginEngines?.entries.length
          || incoming.builtinTools?.entries.length) && artifactGateway.readSetupOverrides) {
          destinationOverrides = await artifactGateway.readSetupOverrides(signal, false, true) ?? destinationOverrides;
          assertCurrent(); signal.throwIfAborted();
        }
        const priceModels: { backendId: string; providerId: string; modelId: string }[] = [];
        const priceEntries = incoming.modelPriceOverrides?.entries ?? [];
        if (snapshot.settings.setupOverrides?.modelPriceOverrides?.entries.length === 0) {
          for (let offset = 0; offset < priceEntries.length; offset += 8) {
            assertCurrent(); signal.throwIfAborted();
            const routes = await Promise.all(priceEntries.slice(offset, offset + 8).map(async entry => {
              const route = entry.route;
              if (!route) return undefined;
              try { await catalogGateway().getModelPriceOverride(route.backendId, route.providerId, route.modelId, signal); return route; }
              catch (error) { if (ConnectError.from(error).code === Code.NotFound) return undefined; throw error; }
            }));
            for (const route of routes) if (route) priceModels.push(route);
          }
          assertCurrent(); signal.throwIfAborted();
        }
        for (const group of ["keepAwake", "remoteControl"] as const) {
          if (destinationOverrides?.[group] && (!destination.managedLocal || destination.deviceId !== destinationOverrides[group].ownerDeviceId)) {
            destinationOverrides = { ...destinationOverrides, [group]: undefined };
          }
        }
        if (destinationOverrides?.rendererPreferences) {
          const target = destinationOverrides.rendererPreferences;
          if (!destination.managedLocal || destination.deviceId !== target.ownerDeviceId || target.clientStoreId !== local.rendererDocumentStoreId) {
            destinationOverrides = { ...destinationOverrides, rendererPreferences: undefined };
          } else {
            const existing = await local.readSetupRendererPreferences(target.clientStoreId, assertCurrent);
            assertCurrent(); signal.throwIfAborted();
            const refreshed = encodeRendererPreferences(existing);
            const appShortcuts = target.appShortcuts && (refreshed.appShortcuts
              ? refreshed.appShortcuts.platform === target.appShortcuts.platform ? refreshed.appShortcuts : undefined
              : { ...target.appShortcuts, entries: [] });
            destinationOverrides = { ...destinationOverrides, rendererPreferences: { ...target, ...refreshed, appShortcuts } };
          }
        }
        let skills: import("./setup-skill-migration.js").SetupSkillsPreview | undefined;
        if (skillOperations) {
          const readDestination = (signal: AbortSignal) => artifactGateway.readSetupGlobalSkills!(signal);
          const [sourceSkills, targetSkills] = await Promise.all([readSourceSkills(signal), readDestination(signal)]);
          skills = await createSetupSkillsPreview({ source: sourceSkills, destination: targetSkills,
            activeBackends: new Set(snapshot.backends.filter(backend => resourceKindsForBackend(backend).includes("skill")).map(backend => backend.id)),
            market: artifactGateway, operations: skillOperations, readSource: readSourceSkills, readDestination, assertCurrent }, signal);
        }
        let extensions: import("./setup-extension-migration.js").SetupExtensionsPreview | undefined;
        let gitSources: import("./setup-extension-git.js").SetupGitPreview | undefined;
        if (extensionOperations) {
          const readPluginSource = (signal: AbortSignal) => fromSource(signal, remote => remote.readSetupExtensionPackages!(false, signal));
          const readDestination = (signal: AbortSignal) => artifactGateway.readSetupExtensionPackages!(true, signal);
          const [source, destination] = await Promise.all([readPluginSource(signal), readDestination(signal)]);
          assertCurrent();
          const backends = new Set(snapshot.backends.filter(backend => resourceKindsForBackend(backend).includes("package")).map(backend => backend.id));
          extensions = createSetupExtensionsPreview({ source, destination, activeBackends: backends,
            market: artifactGateway, operations: extensionOperations, readSource: readPluginSource, readDestination, assertCurrent });
          if (gitOperations && source && destination) gitSources = await createSetupGitPreview({
            packages: extensions.items, backends, registry: artifactGateway, operations: gitOperations, source: readPluginSource, current: assertCurrent,
            origins: (selections, locations, signal) => fromSource(signal, remote =>
              Promise.all(selections.map(selected => remote.readSetupGitSource!(selected, locations, signal))))
          }, signal);
        }
        const mcpServers = mcpOperations && incoming.mcpServers?.entries.length
          ? createSetupMcpPreview(incoming.mcpServers.entries, await artifactGateway.readSetupMcpIds!(signal),
              async requestSignal => (await readSource(requestSignal)).mcpServers?.entries,
              requestSignal => artifactGateway.readSetupMcpIds!(requestSignal), mcpOperations, assertCurrent,
              destination.managedLocal && artifactGateway.prepareSetupMcpCredentials && artifactGateway.applySetupMcpCredentials
                ? async (server, id, requestSignal): Promise<SetupMcpCredentialProgress> => {
                    const check = () => { assertCurrent(); requestSignal.throwIfAborted(); };
                    check();
                    const { offer, applied } = await artifactGateway.prepareSetupMcpCredentials!(id, source.serverId, server, requestSignal);
                    check();
                    if (!offer?.server || offer.sourceServerId !== source.serverId || offer.destinationServerId !== destination.serverId
                      || !equals(SetupMcpServerSchema, offer.server, server)) throw new Error("The receiving credential review changed.");
                    if (applied) return { state: "applied" };
                    const { review, sealed } = await fromSource(requestSignal, async remote => {
                      if (!remote.requestSetupMcpCredentials) throw new Error("The source node does not support MCP credential transfer.");
                      return remote.requestSetupMcpCredentials(offer, requestSignal);
                    });
                    check();
                    const code = sha256HexSync(toBinary(SetupMcpCredentialOfferSchema, offer, { writeUnknownFields: false })).slice(0, 8).toUpperCase();
                    if (!review?.server || review.transferId !== offer.transferId || review.confirmationCode !== code
                      || !equals(SetupMcpServerSchema, review.server, server)) throw new Error("The source returned a different credential review.");
                    if (!sealed || review.state !== SetupMcpCredentialTransferState.APPROVED) return { state: "review", review };
                    const receipt = await artifactGateway.applySetupMcpCredentials!(offer.transferId, sealed, requestSignal);
                    check();
                    if (receipt.transferId !== offer.transferId || receipt.mcpServerId !== server.mcpServerId) {
                      throw new Error("The receiving node returned a different MCP transfer receipt.");
                    }
                    return { state: "applied" };
                  } : undefined)
          : undefined;
        let providers: SetupProviderPreview | undefined;
        if (providerOperations && incoming.customProviders?.entries.length) {
          const entries = incoming.customProviders.entries;
          const backendIds = [...new Set(entries.flatMap(entry => entry.configuration?.runtimes.map(runtime => runtime.backendId) ?? []))];
          const readDestination = (signal: AbortSignal) => artifactGateway.readSetupProviderDestination!(backendIds, signal);
          providers = createSetupProviderPreview(entries, await readDestination(signal),
            async requestSignal => (await readSource(requestSignal)).customProviders?.entries, readDestination, providerOperations, assertCurrent,
            destination.managedLocal && artifactGateway.prepareSetupProviderCredentials && artifactGateway.applySetupProviderCredentials
              ? async (provider, id, requestSignal): Promise<SetupProviderCredentialProgress> => {
                const check = () => { assertCurrent(); requestSignal.throwIfAborted(); };
                check();
                const { offer, applied } = await artifactGateway.prepareSetupProviderCredentials!(id, source.serverId, provider, requestSignal);
                check();
                if (!offer?.provider || offer.sourceServerId !== source.serverId || offer.destinationServerId !== destination.serverId
                  || !equalSetupProviderReview(offer.provider, provider)) throw new Error("The receiving Provider credential review changed.");
                if (applied) return { state: "applied" };
                const { review, sealed } = await fromSource(requestSignal, async remote => {
                  if (!remote.requestSetupProviderCredentials) throw new Error("The source node does not support Provider credential transfer.");
                  return remote.requestSetupProviderCredentials(offer, requestSignal);
                });
                check();
                const code = sha256HexSync(toBinary(SetupProviderCredentialOfferSchema, offer, { writeUnknownFields: false })).slice(0, 8).toUpperCase();
                if (!review?.provider || review.transferId !== offer.transferId || review.confirmationCode !== code
                  || !equalSetupProviderReview(review.provider, provider)) throw new Error("The source returned a different Provider credential review.");
                if (!sealed || review.state !== SetupProviderCredentialTransferState.APPROVED) return { state: "review", review };
                const receipt = await artifactGateway.applySetupProviderCredentials!(offer.transferId, sealed, requestSignal);
                check();
                if (receipt.transferId !== offer.transferId || receipt.providerId !== provider.configuration?.providerId) {
                  throw new Error("The receiving node returned a different Provider transfer receipt.");
                }
                return { state: "applied" };
              } : undefined);
        }
        const builtinCredentials = destination.managedLocal && artifactGateway.prepareSetupBuiltinCredential && artifactGateway.applySetupBuiltinCredential
          ? setupBuiltinCredentialItems(incoming.credentialHints?.builtinCredentials ?? [], destinationOverrides?.credentialHints?.builtinCredentials ?? [],
            (credential, id, requestSignal): Promise<SetupBuiltinCredentialProgress> => exchangeSetupCredential(
              credential, source.serverId, destination.serverId, String(credential.kind), () => { assertCurrent(); requestSignal.throwIfAborted(); }, {
                prepare: () => artifactGateway.prepareSetupBuiltinCredential!(id, source.serverId, credential, requestSignal),
                request: offer => fromSource(requestSignal, async remote => {
                  if (!remote.requestSetupBuiltinCredential) throw new Error("The source node does not support built-in credential transfer.");
                  return remote.requestSetupBuiltinCredential(offer, requestSignal);
                }),
                async apply(transferId, sealed) {
                  const receipt = await artifactGateway.applySetupBuiltinCredential!(transferId, sealed, requestSignal);
                  return { transferId: receipt.transferId, itemId: String(receipt.kind) };
                },
                equal: (a, b) => equals(SetupBuiltinCredentialSchema, a, b),
                encode: offer => toBinary(SetupBuiltinCredentialOfferSchema, offer, { writeUnknownFields: false }),
                approved: SetupBuiltinCredentialTransferState.APPROVED
              })) : undefined;
        const pluginCredentials = destination.managedLocal && artifactGateway.prepareSetupPluginCredential && artifactGateway.applySetupPluginCredential
          ? setupPluginCredentialItems(incoming.credentialHints?.pluginCredentials ?? [], destinationOverrides?.credentialHints?.pluginCredentials ?? [],
            (credential, id, requestSignal): Promise<SetupPluginCredentialProgress> => exchangeSetupCredential(
              credential, source.serverId, destination.serverId, setupPluginCredentialId(credential), () => { assertCurrent(); requestSignal.throwIfAborted(); }, {
                prepare: () => artifactGateway.prepareSetupPluginCredential!(id, source.serverId, credential, requestSignal),
                request: offer => fromSource(requestSignal, async remote => {
                  if (!remote.requestSetupPluginCredential) throw new Error("The source node does not support plugin credential transfer.");
                  return remote.requestSetupPluginCredential(offer, requestSignal);
                }),
                apply: (transferId, sealed) => artifactGateway.applySetupPluginCredential!(transferId, sealed, requestSignal),
                equal: (a, b) => equals(SetupPluginCredentialSchema, a, b),
                encode: offer => toBinary(SetupPluginCredentialOfferSchema, offer, { writeUnknownFields: false }),
                approved: SetupPluginCredentialTransferState.APPROVED
              })) : undefined;
        assertCurrent(); signal.throwIfAborted();
        return { skills, extensions, gitSources, mcpServers, providers, builtinCredentials, pluginCredentials, sshHosts: incoming.sshHosts?.entries,
          credentialChecklist: setupCredentialChecklist(incoming.credentialHints, destinationOverrides?.credentialHints),
          localPermissionChecklist: setupLocalPermissionChecklist(incoming, {
            computerAutomationAvailable: snapshot.settings.computerAutomation.support !== "notImplemented",
            androidAutomationAvailable: snapshot.settings.androidAutomation.support === "supported",
            remoteDesktopAvailable: remoteDesktopOnThisComputer && destinationOverrides?.remoteDesktopEnabled !== undefined
          }),
          async reviewSshHost(selected, requestSignal) {
            const fresh = await readSource(requestSignal);
            assertCurrent(); requestSignal.throwIfAborted();
            if (!/^SHA256:[A-Za-z0-9+/]{43}$/u.test(selected.hostKeyFingerprint)
              || !incoming.sshHosts?.entries.some(row => equals(SetupSshHostSchema, row, selected))
              || !fresh.sshHosts?.entries.some(row => equals(SetupSshHostSchema, row, selected))) {
              throw new Error("The source SSH host changed. Preview the source again.");
            }
            const ids = new Map<string, string>();
            const expiresAt = Date.now() + 30 * 60_000;
            setSetupSshSelection({ owner, generation: linkGatewayGeneration, selection: { host: selected, async enroll(key, submit, signal) {
              assertCurrent(); signal.throwIfAborted();
              if (Date.now() >= expiresAt) throw new Error("The SSH host review expired. Preview the source again.");
              return fromSource(signal, async remote => {
                if (!remote.listSetupSshEnrollments || !remote.requestSetupSshEnrollment) return undefined;
                const list = await remote.listSetupSshEnrollments(selected.sourceTargetId, signal);
                const existing = list.find(row => row.hostId === selected.hostId && row.hostFingerprint === selected.hostKeyFingerprint
                  && row.keyFingerprint === key.expectedFingerprint);
                if (!submit || existing && existing.state !== SetupSshEnrollmentState.DENIED) return existing;
                const publicKey = await artifactGateway.readSshPublicKey(key.id, key.expectedFingerprint, signal);
                assertCurrent(); signal.throwIfAborted();
                const known = ids.get(key.expectedFingerprint);
                const id = known && existing?.state !== SetupSshEnrollmentState.DENIED ? known : randomUuid();
                ids.set(key.expectedFingerprint, id);
                const receipt = await remote.requestSetupSshEnrollment(selected, publicKey, id, signal);
                if (receipt.keyFingerprint !== key.expectedFingerprint) throw new Error("The source returned a different SSH key fingerprint.");
                return receipt;
              });
            } } });
            navigate({ kind: "settings" }, { exactHash: "#/settings/connections/remoteHosts", signal: requestSignal });
          },
          ...createSetupMigrationPlan({ sourceOwner: remoteMachineProfileKey(source), source: incoming, destination: destinationOverrides, readSource, assertCurrent,
          destinationModels: { models: snapshot.models.filter(model => model.available && model.routingEnabled !== false),
            auxiliaryRoutes: snapshot.settings.auxiliaryText.options.filter(option => option.available).map(option => option.route),
            subagents: snapshot.settings.subagentModels, priceModels,
            accessProviders: [...snapshot.providers.map(provider => ({ backendId: provider.backendId, providerId: provider.id })), ...snapshot.models],
            accessModels: [...snapshot.models, ...snapshot.providers.flatMap(provider => provider.credentialSurfaces.flatMap(surface =>
              surface.models.map(model => ({ backendId: provider.backendId, providerId: provider.id, modelId: model.modelId }))))] },
          async submit(group, requestSignal, expiresAt) {
            assertCurrent(); requestSignal.throwIfAborted();
            const saved = (await local.pendingSetupSettingsGroups(destination)).find(operation => operation.groupId === group.id);
            assertCurrent(); requestSignal.throwIfAborted();
            const original = saved ?? { groupId: group.id, operationId: randomUuid(), intentDigest: group.intentDigest };
            if (saved) {
              if (saved.intentDigest !== group.intentDigest) throw new Error("The original settings operation belongs to a different source or selection.");
              const receipt = await check(saved, requestSignal);
              if (receipt.state !== "missing") return receipt;
            } else {
              await local.claimSetupSettingsGroup(destination, { ...original, intentDigest: group.intentDigest });
              try { assertCurrent(); requestSignal.throwIfAborted(); }
              catch (error) { await local.finishSetupSettingsGroup(destination, original); throw error; }
            }
            assertCurrent(); requestSignal.throwIfAborted();
            if (group.mutation.case === "rendererPreferences") {
              try {
                const { operationKey, bodyHash } = rendererPreferenceReview(destination, original.operationId, group.mutation.value);
                local.approveRendererPreferences(group.mutation.value.clientStoreId, operationKey, bodyHash, expiresAt, () => {
                  assertCurrent(); requestSignal.throwIfAborted();
                });
              } catch (error) {
                if (!saved) await local.finishSetupSettingsGroup(destination, original);
                throw error;
              }
            }
            let operation;
            try { operation = await artifactGateway.applySetupSettingsGroup!(group, original.operationId, requestSignal); }
            catch { return check(original, requestSignal); }
            const result = setupGroupReceipt(destination.id, original, operation);
            if (result.state !== "pending") await local.finishSetupSettingsGroup(destination, original);
            return result;
          }
        }) };
      } };
    return api;
  }, [state.activeProfile, state.connectionState, state.profiles, state.sessionAccess, state.setupEntryGeneration, state.machinePresenceByProfile, Boolean(state.snapshot.settings.setupOverrides),
    artifactGateway, catalogGateway, linkGatewayGeneration, machineCacheRevoked, currentMachineCacheOwner, navigate, withPairedSource]);
  const modelPriceApi = useMemo<Pick<AppController, "getModelPriceOverride" | "setModelPriceOverride" | "resetModelPriceOverride">>(() => ({
    getModelPriceOverride: async (...args) => {
      const value = await catalogGateway().getModelPriceOverride(...args);
      catalogGateway();
      return value;
    },
    setModelPriceOverride: async (...args) => {
      const value = await catalogGateway().setModelPriceOverride(...args);
      catalogGateway();
      return value;
    },
    resetModelPriceOverride: async (...args) => {
      const value = await catalogGateway().resetModelPriceOverride(...args);
      catalogGateway();
      return value;
    }
  }), [catalogGateway]);
  const ownerServices = useMemo(() => {
    if (!artifactGateway || state.connectionState !== "connected") return {};
    const expected = desktopRemoteDesktopViewerOwner(state);
    const currentState = () => ({ ...state, activeProfile: activeProfileRef.current, connectionState: connectionStateRef.current,
      connectionGeneration: gatewayGenerationRef.current, snapshot: snapshotRef.current });
    return { inputHandoff: artifactGateway.inputHandoffApi(window.jokoDesktop?.remoteDesktopViewer ? async (peer, requestId, signal) => {
      signal.throwIfAborted(); catalogGateway();
      await openDesktopRemoteDesktopViewer({ get state() { return currentState(); } }, expected,
        { deviceId: peer.targetDeviceId, name: "Input window", inputHandoffRequestId: requestId });
      signal.throwIfAborted(); catalogGateway();
    } : undefined, window.jokoDesktop?.inputHandoff ? async (requestId, revision, digest) => {
      catalogGateway();
      const raised = await window.jokoDesktop!.inputHandoff!.bringToFront(requestId, revision, digest);
      catalogGateway();
      return raised;
    } : undefined), providerSharing: artifactGateway.providerSharingApi(), partnerNetwork: artifactGateway.partnerNetworkApi(), partnerIdentity: artifactGateway.partnerIdentityApi(), providerGroups: artifactGateway.providerGroupSettingsApi(),
    readProviderSharingCatalog: (signal: AbortSignal) => catalogGateway().providerSharingCatalog(signal) };
  }, [artifactGateway, state.connectionState, state.activeProfile, linkGatewayGeneration, catalogGateway]);
  useEffect(() => {
    for (const [pageId, preview] of htmlPreviewsRef.current) {
      const browser = state.snapshot.browsers.find((value) => value.id === preview.browserId);
      const session = state.snapshot.sessions.find((value) => value.id === preview.sessionId);
      const page = browser?.pages.find((value) => value.id === pageId && value.state !== "closed");
      const ownerWindow = preview.ownerDocument.defaultView;
      if (preview.gateway !== gatewayRef.current || preview.gatewayGeneration !== gatewayGenerationRef.current
        || state.connectionState !== "connected" || browser?.generation !== preview.browserGeneration
        || page === undefined || session === undefined
        || session.targetId !== preview.targetId || session.generation !== preview.sessionGeneration || session.archived
        || ownerWindow === null || ownerWindow.closed) {
        htmlPreviewsRef.current.delete(pageId); continue;
      }
      const active = browser.state === "ready" && browser.takeover?.state === "active" && browser.takeover.pageId === pageId
        && page.state === "ready" && preview.reload.observePageUrl(page.url)
        && ownerWindow.location.hash === preview.ownerHash && state.preferences.inspectorOpen
        && isWorkspaceHtmlPreviewVisible(preview.ownerDocument, browser.id, pageId);
      if (preview.reload.observe(session, state.snapshot.timelineBySession.get(session.id) ?? [], active)) {
        void preview.gateway.performBrowserTakeoverAction(browser.id, pageId, { kind: "navigationCommand", command: "reload" })
          .catch((error: unknown) => {
            if (htmlPreviewsRef.current.get(pageId) === preview && gatewayRef.current === preview.gateway
              && connectionStateRef.current === "connected" && isWorkspaceHtmlPreviewVisible(preview.ownerDocument, browser.id, pageId)) {
              setState((current) => ({ ...current, error: messageOf(error) }));
            }
          });
      }
    }
  }, [state.snapshot, state.connectionState, state.preferences.inspectorOpen]);
  const openLink = useCallback(async (destination: string | { readonly workspaceId: string; readonly path: string }, options?: HttpLinkOpenOptions & { readonly sessionId?: string }): Promise<void> => {
    const ownerDocument = options?.action?.ownerDocument ?? document;
    const request = new AbortController();
    const action = { ownerDocument, signal: options?.action === undefined ? request.signal : AbortSignal.any([request.signal, options.action.signal]) };
    const ownerWindow = ownerDocument.defaultView;
    const route = routeRef.current;
    const initialHash = ownerWindow?.location.hash;
    const assertCurrent = (): void => {
      assertBrowserActionCurrent(action);
      if (gatewayRef.current !== artifactGateway || gatewayGenerationRef.current !== linkGatewayGeneration
        || (artifactGateway !== undefined && connectionStateRef.current !== "connected")
        || routeRef.current !== route || ownerWindow?.location.hash !== initialHash) throw new Error("The link's source is no longer current.");
    };
    const retire = (): void => request.abort();
    ownerWindow?.addEventListener("pagehide", retire);
    const showBrowser = async (browserId: string, pageId: string, sessionId: string): Promise<void> => {
      assertCurrent();
      await updatePreferences({ inspectorOpen: true });
      assertCurrent();
      if (ownerWindow !== window && ownerWindow !== null) ownerWindow.location.hash = appRouteHash({ kind: "session", sessionId });
      else if (route.kind !== "session" || route.sessionId !== sessionId) navigate({ kind: "session", sessionId });
      const requestId = ++browserInspectorRequestRef.current;
      setState((current) => ({ ...current, browserInspectorFocusRequest: { sessionId, browserId, pageId, requestId } }));
    };
    try {
      if (typeof destination !== "string") {
        assertCurrent();
        if (artifactGateway === undefined || options?.sessionId === undefined) throw new Error("An active connected task is required to preview HTML.");
        const session = snapshotRef.current.sessions.find((value) => value.id === options.sessionId);
        if (session === undefined || session.archived) throw new Error("An active connected task is required to preview HTML.");
        const preference = options.forceExternal === true ? "external" : options.forceSidebar === true ? "sidebar" : preferencesRef.current.localLinkOpenPreference;
        const configuredBrowserIds = new Set(snapshotRef.current.settings.browsers
          .filter((settings) => settings.automationTarget === preference
            && settings.support === "supported"
            && settings.targetSettings.some((target) => target.targetId === session.targetId && target.enabled))
          .map((settings) => settings.browserProviderId));
        const browser = snapshotRef.current.browsers.find((candidate) =>
          configuredBrowserIds.has(candidate.id)
          && (candidate.state === "ready" || (preference === "external" && candidate.state === "stopped")));
        if (browser === undefined) {
          if (preference === "external") throw new WorkspaceHtmlExternalUnavailableError();
          throw new Error("The sidebar Browser is unavailable.");
        }
        const snapshot = await artifactGateway.readWorkspaceHtmlSnapshot(options.sessionId, destination.workspaceId, destination.path, action.signal);
        assertCurrent();
        const pageId = await artifactGateway.openBrowserPage(browser.id, options.sessionId, "", preference, "", snapshot.file);
        assertCurrent();
        if (preference === "external") return;
        await showBrowser(browser.id, pageId, options.sessionId);
        const reload = new WorkspaceHtmlAutoReload(snapshot.file.workspaceId, snapshot.file.relativePath);
        reload.observe(session, [], true);
        htmlPreviewsRef.current.set(pageId, { gateway: artifactGateway, gatewayGeneration: linkGatewayGeneration,
          browserId: browser.id, browserGeneration: browser.generation, sessionId: session.id, targetId: session.targetId,
          sessionGeneration: session.generation, ownerDocument, ownerHash: ownerWindow?.location.hash, reload });
        return;
      }
      const url = destination;
      await openHttpLinkWithPreference({
        url, preference: resolveLinkOpenPreference(preferencesRef.current, url, options),
        browsers: snapshotRef.current.browsers, sessionId: options?.sessionId, assertCurrent,
        openPage: (browserId, sessionId, targetUrl) => {
          assertCurrent();
          if (artifactGateway === undefined) throw new Error("Connect to Joko before opening a Browser page.");
          return artifactGateway.openBrowserPage(browserId, sessionId, targetUrl, "sidebar");
        },
        showBrowser,
        openExternal: (targetUrl) => openExternalHttpUrl(targetUrl, ownerDocument)
      });
    } finally { ownerWindow?.removeEventListener("pagehide", retire); }
  }, [artifactGateway, linkGatewayGeneration, navigate, updatePreferences]);
  const openHttpLink = useCallback<AppController["openHttpLink"]>((url, options) => openLink(url, options), [openLink]);
  const openWorkspaceHtml = useCallback<AppController["openWorkspaceHtml"]>((sessionId, workspaceId, path, options) => openLink({ workspaceId, path }, { ...options, sessionId }), [openLink]);
  const draftStore = localRef.current;
  const draftServerId = state.activeProfile?.serverId;
  const draftProfileId = state.activeProfile?.id;
  const historyRewindReceipts = useMemo<AppController["historyRewindReceipts"]>(() => {
    const profile = state.activeProfile;
    if (!profile || !draftStore || state.connectionState !== "connected" || state.sessionAccess !== undefined || state.taskSource?.kind === "joined") return;
    const storage = () => {
      taskGateway();
      if (activeProfileRef.current !== profile) throw new Error("The original dialogue rewind connection changed.");
      return draftStore;
    };
    return {
      read: (id, backendId, targetId) => storage().readHistoryRewind(profile, id, backendId, targetId),
      claim: record => storage().claimHistoryRewind(profile, record),
      finish: record => storage().finishHistoryRewind(profile, record)
    };
  }, [state.activeProfile, state.connectionState, state.sessionAccess, state.taskSource?.kind, draftStore, taskGateway]);
  const pendingDeletions = useMemo(() => {
    const profile = state.activeProfile, client = artifactGateway;
    if (!profile || state.connectionState !== "connected" || state.sessionAccess !== undefined || !draftStore || !client?.readTaskDeletion) return;
    return bindTaskDeletions(profile, draftStore, {
      deleteSession: (id, deleteNative, operationId) => client.deleteSession(id, deleteNative, operationId),
      deleteSchedule: (id, disposition, operationId) => client.deleteSchedule(id, disposition, operationId),
      read: client.readTaskDeletion.bind(client)
    }, taskGateway);
  }, [state.activeProfile, state.connectionState, state.sessionAccess, draftStore, artifactGateway, taskGateway]);
  useEffect(() => {
    if (pane) return;
    if (!pendingDeletions) return;
    return watchTaskDeletions(pendingDeletions);
  }, [pendingDeletions]);
  const taskDeletion = useMemo<Pick<AppController, "deleteSession" | "deleteSchedule">>(() => {
    const discard = async (sessionIds: readonly string[]) => {
      if (draftStore && draftServerId && draftProfileId) await draftStore.discardDeletedSessionDrafts(draftServerId, draftProfileId, sessionIds);
    };
    return {
      deleteSession: async (sessionId, deleteNative) => {
        if (pendingDeletions) { await pendingDeletions.remove({ kind: "session", id: sessionId, deleteNative }); return; }
        await taskGateway().deleteSession(sessionId, deleteNative);
        await discard([sessionId]);
      },
      deleteSchedule: async (scheduleId, disposition) => {
        if (pendingDeletions && disposition === "delete") {
          const result = await pendingDeletions.remove({ kind: "schedule", id: scheduleId });
          if (!result) throw new Error("The original Schedule deletion has not been confirmed.");
          return result;
        }
        const result = await taskGateway().deleteSchedule(scheduleId, disposition);
        if (disposition === "delete" && result.scheduleId === scheduleId && result.disposition === disposition) {
          await discard(confirmedScheduleDraftDeletions(result, scheduleId));
        }
        return result;
      }
    };
  }, [draftStore, draftServerId, draftProfileId, taskGateway, pendingDeletions]);
  const withDraftSurface = useCallback(async <T,>(sessionId: string, run: (surface: import("./local-state.js").SessionDraftSurface) => Promise<T>,
    mode?: "current-task"): Promise<T> => {
    if (draftServerId === undefined || draftProfileId === undefined) throw new Error("Connect to Joko before using a task draft.");
    const original = paneRef.current?.binding;
    if (original && (!original.isCurrent() || sessionId !== original.sessionId)) throw new Error("The original Partner draft changed.");
    const search = window.location.search, bridge = window.jokoDesktop?.sessionWindows;
    const bootSession = new URLSearchParams(search).get("bootSession");
    const child = snapshotRef.current.sessions.find(session => session.id === sessionId);
    const sideChatSource = bootSession && bootSession !== sessionId && child?.derivationOrigin?.sideChat === true
      && child.derivationOrigin.sourceSessionId === bootSession ? bootSession : undefined;
    const routeOwnsDraft = (route: AppRoute): boolean => route.kind === "files" ? route.sessionId === sessionId
      : route.kind === "session" && route.sessionId === sessionId && route.partnerId === undefined && route.backgroundExtensionId === undefined
        && (route.profileId === undefined || route.profileId === draftProfileId) && (route.serverId === undefined || route.serverId === draftServerId);
    const navigationRevision = navigationRevisionRef.current;
    const currentTaskRoute = (): boolean => navigationRevisionRef.current === navigationRevision && routeOwnsDraft(routeRef.current)
      && routeOwnsDraft(routeFromHash(window.location.hash));
    const ordinarySession = (candidate: typeof child): boolean => candidate !== undefined && !candidate.hidden && candidate.derivationOrigin?.sideChat !== true;
    const navigationAnchor = mode === "current-task" && bootSession && bootSession !== sessionId && ordinarySession(child) && currentTaskRoute()
      ? bootSession : undefined;
    const anchor = sideChatSource !== undefined ? { kind: "side-chat" as const, sessionId: sideChatSource }
      : navigationAnchor === undefined ? undefined : { kind: "navigation" as const, sessionId: navigationAnchor };
    const lineage = (value: typeof child) => value === undefined ? undefined : JSON.stringify([
      value.id, value.backendId, value.targetId, value.generation.toString(), value.derivationOrigin
    ]);
    const originalLineage = lineage(child);
    const partnerOwner = partnerWindowOwnerRef.current;
    const verifiedPartnerSessionId = verifiedPartnerWindowSession(partnerOwner, activeProfileRef.current, routeRef.current);
    let retired = false;
    const retire = () => { retired = true; };
    window.addEventListener("pagehide", retire, { once: true });
    const current = (): boolean => {
      if (retired || window.location.search !== search || window.jokoDesktop?.sessionWindows !== bridge || gatewayRef.current !== artifactGateway
        || gatewayGenerationRef.current !== linkGatewayGeneration || activeProfileRef.current?.serverId !== draftServerId
        || activeProfileRef.current.id !== draftProfileId) return false;
      if (partnerOwner !== undefined) {
        return sessionId === verifiedPartnerSessionId && verifiedPartnerWindowSession(partnerOwner, activeProfileRef.current, routeRef.current) === sessionId;
      }
      if (anchor === undefined) return true;
      const candidate = snapshotRef.current.sessions.find(session => session.id === sessionId);
      return lineage(candidate) === originalLineage && (anchor.kind === "side-chat" || (ordinarySession(candidate) && currentTaskRoute()));
    };
    try {
      const surface = await sessionDraftSurface(draftProfileId, sessionId, current, anchor, verifiedPartnerSessionId);
      if (original && !original.isCurrent() || surface !== "application" && !current()) throw new Error("The task draft window owner is no longer current.");
      const result = await run(surface);
      if (original && !original.isCurrent() || surface !== "application" && !current()) throw new Error("The task draft window owner is no longer current.");
      return result;
    } finally { window.removeEventListener("pagehide", retire); }
  }, [draftServerId, draftProfileId, artifactGateway, linkGatewayGeneration]);
  const newTaskDraftScope = state.activeProfile === undefined ? undefined : newSessionDraftScope(state.activeProfile);
  const contactsDraft = state.route.kind === "newSession" ? state.route.contactsDraft : undefined;
  const composerDraftScope = contactsDraft === undefined ? newTaskDraftScope
    : contactsDraftOwnerMatches(contactsDraft, state.activeProfile) ? `${newTaskDraftScope}\u0000contacts` : undefined;
  const newTaskDraftOperationTailsRef = useRef(new Map<string, Promise<void>>());
  const taskCreationPresentationRef = useRef(new Map<string, (sessionId?: string, accepted?: boolean) => void>());
  const newTaskDraftApi = useMemo(() => {
    const scope = (): string => {
      if (newTaskDraftScope === undefined) throw new Error("Connect to Joko before using a new-task draft.");
      return newTaskDraftScope;
    };
    const draftScope = (): string => {
      if (composerDraftScope === undefined) throw new Error("The draft's original connection is unavailable.");
      return composerDraftScope;
    };
    const enqueue = (selectedScope: string, write: () => Promise<void>): Promise<void> => {
      const previous = newTaskDraftOperationTailsRef.current.get(selectedScope) ?? Promise.resolve();
      const operation = previous.catch(() => undefined).then(write);
      const tail = operation.catch(() => undefined);
      newTaskDraftOperationTailsRef.current.set(selectedScope, tail);
      void tail.then(() => {
        if (newTaskDraftOperationTailsRef.current.get(selectedScope) === tail) {
          newTaskDraftOperationTailsRef.current.delete(selectedScope);
        }
      });
      return operation;
    };
    const profile = state.activeProfile;
    const queuedTaskCreations: AppController["queuedTaskCreations"] = !draftStore || !profile || state.sessionAccess || state.taskSource?.kind === "joined"
      ? undefined : ((): NonNullable<AppController["queuedTaskCreations"]> => {
        const owner = extensionSettingsProfileKey(profile);
        const active = () => {
          const current = activeProfileRef.current, route = routeRef.current, query = new URLSearchParams(window.location.search);
          return !!current && extensionSettingsProfileKey(current) === owner && route.kind === "newSession" && !route.contactsDraft
            && !route.recommendationNonce && !partnerWindowOwnerRef.current && !query.has("partnerWindow") && !query.has("sessionWindow");
        };
        const requireOwner = () => { if (!active()) throw new Error("The original new-task editor is no longer active."); };
        const targetKey = (selection: NewSessionDraftSelection) => {
          if (!active()) return;
          return selection.kind === "target" ? offlineCreationTargetKey(snapshotRef.current, selection.targetId)
            : offlineDialogueBackendKey(snapshotRef.current, selection.backendId);
        };
        const canStart = (selection: NewSessionDraftSelection) => {
          const client = gatewayRef.current;
          return connectionStateRef.current === "connected" && !!targetKey(selection) && !!client?.prepareQueuedTaskCreation
            && !!client.readQueuedTaskCreation && !!client.submitQueuedTaskCreation && !!client.cancelQueuedTaskCreation && !!client.readTaskInput;
        };
        return {
          canQueue: selection => connectionStateRef.current === "offline" && targetKey(selection) !== undefined,
          canStart,
          queue: async (draft, source, lastSaved, queueOptions) => {
            const { presentation, paired } = queueOptions ?? {};
            const { selection, ...options } = draft;
            const key = targetKey(selection), selectedTargetId = selection.kind === "target" ? selection.targetId : undefined;
            const target = snapshotRef.current.targets.find(item => item.id === selectedTargetId);
            const backendId = selection.kind === "target" ? target?.backendId : selection.backendId;
            const expected = selection.kind === "target" ? draft.expectedTargetRevision : undefined;
            if (!key || !backendId || (presentation ? !canStart(selection) : connectionStateRef.current !== "offline")
              || selection.kind === "target" && (expected === undefined || target?.revision !== expected)) {
              throw new Error("The original workspace is unavailable for queued creation.");
            }
            const linkedWorktree = selection.kind === "target" ? source.worktree?.linked : undefined;
            const ownedDraft = sessionDraftWithPersonalization({ ...options, worktree: linkedWorktree ? undefined : options.worktree,
              expectedTargetRevision: expected, targetId: selectedTargetId ?? "" },
              personalizationPromptForOwner(preferencesRef.current.personalizationPrompts, profile.serverId));
            const operationId = randomUuid(), firstInputOperationId = randomUuid();
            const stage = () => enqueue(scope(), async () => {
              if (targetKey(selection) !== key) throw new Error("The original paired workspace changed before the task could be queued.");
              const pairedNewDraftClear = paired?.owner === owner && newDraftOriginCurrent(paired, snapshotRef.current)
                ? await draftStore.newComposerCheckpoint(profile).then(base => preparePairedNewDraftClear(paired, base, source,
                  new AbortController().signal)).catch(() => undefined) : undefined;
              if (targetKey(selection) !== key) throw new Error("The original paired workspace changed before the task could be queued.");
              return draftStore.queueTaskCreation(profile, { revision: 1, operationId, firstInputOperationId,
                ...(selection.kind === "dialogue" ? { dialogueTargetOperationId: randomUuid() } : {}),
                ...(linkedWorktree === undefined ? {} : { linkedWorktree }),
                ...(ownedDraft.worktree && preferencesRef.current.worktreeModelNaming && source.text.trim()
                  && { worktreeNaming: { phase: "requested" as const } }),
                draft: ownedDraft, targetKey: key, backendId, enqueuedAt: Date.now(),
                preparation: source.preparation, ...(pairedNewDraftClear === undefined ? {} : { pairedNewDraftClear }) }, source, lastSaved);
            });
            if (!presentation) return stage();
            presentation.signal.throwIfAborted();
            const creationKey = `${owner}\u0000${operationId}`, inputKey = `${owner}\u0000${firstInputOperationId}`;
            let finish!: () => void;
            const pending = new Promise<void>(resolve => { finish = resolve; });
            let revealed: Promise<void> | undefined;
            const reveal = (id: string) => revealed ??= Promise.resolve().then(() => presentation.created(id)).catch(() => undefined);
            presentation.signal.addEventListener("abort", finish, { once: true });
            taskCreationPresentationRef.current.set(creationKey, id => { if (id) void reveal(id); else finish(); });
            taskCreationPresentationRef.current.set(inputKey, (id, accepted) => {
              if (!id) { finish(); return; }
              void reveal(id).then(() => { if (accepted) presentation.accepted(id); }).catch(() => undefined).finally(finish);
            });
            try {
              await stage();
              presentation.staged();
              await pending;
            } finally {
              taskCreationPresentationRef.current.delete(creationKey);
              taskCreationPresentationRef.current.delete(inputKey);
              presentation.signal.removeEventListener("abort", finish);
            }
          },
          list: async () => {
            if (!active()) return [];
            const rows = await draftStore.listQueuedTaskCreations(profile);
            return active() ? rows.map(item => queuedTaskCreationView(item.record, item.form)) : [];
          },
          subscribe: update => {
            draftStore.queuedTaskCreationChanges.addEventListener("change", update);
            window.addEventListener("focus", update);
            return () => { draftStore.queuedTaskCreationChanges.removeEventListener("change", update); window.removeEventListener("focus", update); };
          },
          cancel: async operationId => { requireOwner(); await draftStore.updateQueuedTaskCreation(profile, operationId, "cancel"); },
          restore: operationId => {
            requireOwner();
            return enqueue(scope(), () => { requireOwner(); return draftStore.restoreQueuedTaskCreation(profile, operationId); });
          }
        };
      })();
    return {
      queuedTaskCreations,
      appendDetachedScreenshot: !draftStore || !profile || state.sessionAccess || state.taskSource?.kind === "joined" ? undefined
        : (async (destination, image, current) => {
          const { address } = destination, owner = extensionSettingsProfileKey(profile);
          const valid = () => {
            if (!current() || !activeProfileRef.current || extensionSettingsProfileKey(activeProfileRef.current) !== owner) return false;
            if (address.kind === "new") return true;
            const session = snapshotRef.current.sessions.find(item => item.id === address.sessionId);
            return !!session && !session.archived && taskCaptureAddress(session).identity === address.identity;
          };
          if (!valid()) return false;
          if (address.kind === "task") return withDraftSurface(address.sessionId, async surface =>
            surface === "application" && draftStore.appendDetachedScreenshot(profile, destination, image, valid), "current-task");
          let saved = false;
          await enqueue(address.contacts ? scope() + "\u0000contacts" : scope(), async () => {
            saved = await draftStore.appendDetachedScreenshot(profile, destination, image, valid);
          });
          return saved;
        }) satisfies import("./region-capture-composer.js").SaveDetachedCapture,
      taskTeams: profile && draftStore && !state.sessionAccess && state.taskSource?.kind !== "joined"
        ? draftStore.taskTeams(profile) : undefined,
      readNewSessionDraft: async (): Promise<NewSessionLocalDraft | undefined> => {
        const selectedScope = draftScope();
        await newTaskDraftOperationTailsRef.current.get(selectedScope);
        return requireLocal(draftStore).readNewSessionDraft(selectedScope);
      },
      saveNewSessionDraft: (draft: NewSessionLocalDraft, paired?: PairedNewDraftOrigin): Promise<void> => {
        const selectedScope = draftScope();
        const query = new URLSearchParams(window.location.search);
        if (paired && selectedScope === newTaskDraftScope && !query.has("partnerWindow") && !query.has("sessionWindow")) {
          return enqueue(selectedScope, () => requireLocal(draftStore).saveNewSessionDraft(selectedScope, draft, paired));
        }
        return enqueue(selectedScope, () => requireLocal(draftStore).saveNewSessionDraft(selectedScope, draft));
      },
      clearNewSessionDraft: (): Promise<void> => {
        const selectedScope = draftScope();
        return enqueue(selectedScope, () => requireLocal(draftStore).clearNewSessionDraft(selectedScope));
      },
      readRecentProjects: (): Promise<readonly RecentProject[]> => requireLocal(draftStore).readRecentProjects(scope(), entry => {
        const active = activeProfileRef.current;
        return !!active && !!profile && connectionStateRef.current === "connected"
          && extensionSettingsProfileKey(active) === extensionSettingsProfileKey(profile)
          && retiredNewTaskProject(snapshotRef.current, entry.targetId);
      }),
      recordRecentProject: (entry: RecentProject): Promise<readonly RecentProject[]> => requireLocal(draftStore).recordRecentProject(scope(), entry),
      removeRecentProject: (entry: RecentProject): Promise<readonly RecentProject[]> => requireLocal(draftStore).removeRecentProject(scope(), entry),
      readPendingExtensionUse: (): Promise<PendingExtensionUseView | undefined> => requireLocal(draftStore).readPendingExtensionUse(scope()),
      savePendingExtensionUse: (value: PendingExtensionUseView): Promise<void> => requireLocal(draftStore).savePendingExtensionUse(scope(), value),
      clearPendingExtensionUse: (): Promise<void> => requireLocal(draftStore).clearPendingExtensionUse(scope()),
      readPendingExtensionSuggestion: (nonce?: string): Promise<PendingExtensionSuggestionView | undefined> =>
        requireLocal(draftStore).readPendingExtensionSuggestion(scope(), nonce),
      savePendingExtensionSuggestion: (value: PendingExtensionSuggestionView): Promise<void> =>
        requireLocal(draftStore).savePendingExtensionSuggestion(scope(), value),
      compareAndSetPendingExtensionSuggestion: (
        expected: PendingExtensionSuggestionView,
        next?: PendingExtensionSuggestionView
      ): Promise<boolean> => requireLocal(draftStore).compareAndSetPendingExtensionSuggestion(scope(), expected, next),
      consumePendingExtensionSuggestion: (
        nonce: string,
        contextKey: string
      ): Promise<PendingExtensionSuggestionView | undefined> =>
        requireLocal(draftStore).consumePendingExtensionSuggestion(scope(), nonce, contextKey),
      readExtensionSuggestionHistory: () =>
        requireLocal(draftStore).readExtensionSuggestionHistory(scope()).catch(() => ({ recentIds: [], usedInstallations: {} })),
      recordExtensionSuggestionUse: async (extensionId: string, expectedRevision: bigint, pendingAddedAt?: number): Promise<void> => {
        try {
          if (window.jokoDesktop) await catalogGateway().recordExtensionSuggestionUse(extensionId, expectedRevision);
          else await requireLocal(draftStore).recordExtensionSuggestionUse(scope(), extensionId, pendingAddedAt);
        } catch {
          // Usage hints are optional ordering metadata; submission already succeeded.
        }
      }
    };
  }, [catalogGateway, draftStore, newTaskDraftScope, composerDraftScope, state.activeProfile, state.sessionAccess, state.taskSource?.kind, withDraftSurface]);
  const openNewComposerDraft = useCallback<NonNullable<AppController["openNewComposerDraft"]>>(async signal => {
    const profile = state.activeProfile, active = activeProfileRef.current, route = routeRef.current;
    const query = new URLSearchParams(window.location.search);
    if (!profile || !active || !draftStore || route.kind !== "newSession" || route.contactsDraft || route.recommendationNonce
      || state.sessionAccess || state.taskSource?.kind === "joined" || partnerWindowOwnerRef.current
      || query.has("partnerWindow") || query.has("sessionWindow") || extensionSettingsProfileKey(active) !== extensionSettingsProfileKey(profile)) return;
    const port = taskGateway().newComposerDraft?.(profile, signal);
    return port && { ...port, checkpoint: (next?: import("@joko/connection-transport").DraftCheckpoint) =>
      draftStore.newComposerCheckpoint(profile, next) };
  }, [state.activeProfile, state.sessionAccess, state.taskSource?.kind, draftStore, taskGateway]);

  const openPairedDraft = useCallback<NonNullable<AppController["openPairedDraft"]>>(async (id, generation, signal) => {
    const port = taskGateway().pairedDraft?.(id, generation, signal);
    const profile = state.activeProfile;
    if (!port || !profile || !draftStore) return;
    return withDraftSurface(id, async surface => {
      signal.throwIfAborted();
      return { ...port, checkpoint: (next?: import("@joko/connection-transport").DraftCheckpoint) =>
        draftStore.pairedDraftCheckpoint(profile, id, generation, surface, next) };
    }, "current-task");
  }, [taskGateway, state.activeProfile, draftStore, withDraftSurface]);
  useEffect(() => {
    if (pane) return;
    const profile = state.activeProfile;
    const query = new URLSearchParams(window.location.search);
    if (!profile || !draftStore || !artifactGateway || !artifactGateway.pairedDraft && !artifactGateway.newComposerDraft
      || state.connectionState !== "connected" || state.sessionAccess || state.taskSource?.kind === "joined"
      || query.has("sessionWindow") || query.has("partnerWindow") || partnerApplicationWindowIdentity(window.location)) return;
    const lifetime = new AbortController();
    const original = (pin: string) => !lifetime.signal.aborted && gatewayRef.current === artifactGateway
      && gatewayGenerationRef.current === linkGatewayGeneration && connectionStateRef.current === "connected"
      && !partnerWindowOwnerRef.current && activeProfileRef.current !== undefined && extensionSettingsProfileKey(activeProfileRef.current) === pin;
    const current = (row: PendingPairedDraft) => {
      const task = snapshotRef.current.sessions.find(item => item.id === row.id), route = routeRef.current;
      return original(row.owner)
        && task?.composerDraftSync === true && !task.archived && task.generation === row.generation && task.backendId === row.backendId
        && task.targetId === row.targetId && !((route.kind === "session" || route.kind === "files") && route.sessionId === row.id);
    };
    let timer: ReturnType<typeof setTimeout>;
    let running = false, requested = false, delay = 2000;
    const run = async () => {
      if (lifetime.signal.aborted) return;
      if (running) { requested = true; return; }
      running = true;
      const retry = await flushPairedDraftOutbox(draftStore, profile, lifetime.signal, current,
        row => taskGateway().pairedDraft?.(row.id, row.generation, lifetime.signal),
        artifactGateway.newComposerDraft && routeRef.current.kind !== "newSession" ? {
          current: row => original(row.owner) && routeRef.current.kind !== "newSession"
            && !newTaskDraftOperationTailsRef.current.has(newSessionDraftScope(profile)) && newDraftOriginCurrent(row, snapshotRef.current),
          open: () => taskGateway().newComposerDraft?.(profile, lifetime.signal)
        } : undefined).catch(() => true);
      running = false;
      if (!lifetime.signal.aborted && (requested || retry)) {
        timer = setTimeout(run, requested ? 200 : delay);
        delay = requested ? 2000 : Math.min(delay * 2, 60_000);
      }
      requested = false;
    };
    const wake = () => { clearTimeout(timer); delay = 2000; timer = setTimeout(run, 200); };
    wake();
    draftStore.pairedDraftChanges?.addEventListener("pending", wake);
    window.addEventListener("focus", wake);
    window.addEventListener("online", wake);
    return () => { lifetime.abort(); clearTimeout(timer); draftStore.pairedDraftChanges?.removeEventListener("pending", wake);
      window.removeEventListener("focus", wake); window.removeEventListener("online", wake); };
  }, [state.activeProfile, state.connectionState, state.sessionAccess, state.taskSource?.kind, state.route, draftStore, artifactGateway, linkGatewayGeneration, taskGateway]);
  useEffect(() => {
    if (pane) return;
    const profile = state.activeProfile;
    const query = new URLSearchParams(window.location.search);
    if (!profile || !artifactGateway?.watchPairedDraftPresence
      || state.connectionState !== "connected" || state.sessionAccess || state.taskSource?.kind === "joined"
      || query.has("sessionWindow") || query.has("partnerWindow") || partnerApplicationWindowIdentity(window.location)) {
      setState(previous => previous.pairedDraftSessionIds === undefined ? previous : { ...previous, pairedDraftSessionIds: undefined });
      return;
    }
    const lifetime = new AbortController();
    let stop: (() => void) | undefined;
    try {
      stop = artifactGateway.watchPairedDraftPresence((presence) => {
        if (lifetime.signal.aborted || gatewayRef.current !== artifactGateway
          || gatewayGenerationRef.current !== linkGatewayGeneration) return;
        setState(previous => ({ ...previous, pairedDraftSessionIds: presence.sessionIds }));
      }, lifetime.signal);
    } catch {
      setState(previous => previous.pairedDraftSessionIds === undefined ? previous : { ...previous, pairedDraftSessionIds: undefined });
    }
    return () => {
      lifetime.abort();
      stop?.();
    };
  }, [state.activeProfile, state.connectionState, state.sessionAccess, state.taskSource?.kind, artifactGateway, linkGatewayGeneration]);
  const projectCreationAvailable = state.connectionState === "connected" && !state.sessionAccess
    && state.taskSource?.kind !== "joined" && artifactGateway?.projectCreation !== undefined;
  const openProjectCreation = useCallback<NonNullable<AppController["projectCreation"]>>((signal) => {
    if (!projectCreationAvailable) return undefined;
    return artifactGateway?.projectCreation?.(signal);
  }, [artifactGateway, projectCreationAvailable]);
  const externalHistoryAvailable = state.connectionState === "connected" && !state.sessionAccess
    && state.taskSource?.kind !== "joined" && artifactGateway?.externalSessionImport !== undefined;
  const openExternalSessionImport = useCallback<NonNullable<AppController["externalSessionImport"]>>((signal) => {
    if (!externalHistoryAvailable) return undefined;
    return artifactGateway?.externalSessionImport?.(signal);
  }, [artifactGateway, externalHistoryAvailable]);
  const readDraft = useCallback<AppController["readDraft"]>(async (sessionId) => {
    if (draftServerId === undefined || draftProfileId === undefined) return Promise.reject(new Error("Connect to Joko before reading a task draft."));
    return withDraftSurface(sessionId, surface => requireLocal(draftStore).readDraft(draftServerId, draftProfileId, sessionId, surface), "current-task");
  }, [draftStore, draftServerId, draftProfileId, withDraftSurface]);
  const saveDraft = useCallback<AppController["saveDraft"]>(async (sessionId, draft, paired) => {
    if (draftServerId === undefined || draftProfileId === undefined) return Promise.reject(new Error("Connect to Joko before saving a task draft."));
    const profile = state.activeProfile;
    return withDraftSurface(sessionId, surface => {
      const local = requireLocal(draftStore);
      if (paired && profile && surface === "application") {
        return local.saveDraft(draftServerId, draftProfileId, sessionId, draft, surface, { ...paired, owner: extensionSettingsProfileKey(profile) });
      }
      return local.saveDraft(draftServerId, draftProfileId, sessionId, draft, surface);
    }, "current-task");
  }, [draftStore, draftServerId, draftProfileId, state.activeProfile, withDraftSurface]);
  const navigateSessionBranch = useCallback<AppController["navigateSessionBranch"]>((sessionId, target, options) => {
    if (artifactGateway === undefined) return Promise.reject(new Error("Connect to Joko before navigating a task."));
    return artifactGateway.navigateSessionBranch(sessionId, target, options);
  }, [artifactGateway]);
  const readDraftSnapshot = useCallback<AppController["readDraftSnapshot"]>(async (sessionId) => {
    if (draftServerId === undefined || draftProfileId === undefined) return Promise.reject(new Error("Connect to Joko before reading a task draft."));
    return withDraftSurface(sessionId, surface => requireLocal(draftStore).readDraftSnapshot(draftServerId, draftProfileId, sessionId, surface), "current-task");
  }, [draftStore, draftServerId, draftProfileId, withDraftSurface]);
  const saveDraftIfRevision = useCallback<AppController["saveDraftIfRevision"]>(async (sessionId, draft, revision) => {
    if (draftServerId === undefined || draftProfileId === undefined) return Promise.reject(new Error("Connect to Joko before saving a task draft."));
    return withDraftSurface(sessionId, surface => requireLocal(draftStore).saveDraftIfRevision(draftServerId, draftProfileId, sessionId, draft, revision, surface), "current-task");
  }, [draftStore, draftServerId, draftProfileId, withDraftSurface]);
  const readPendingSideChat = useCallback(async (sourceSessionId: string) => {
    if (!draftServerId || !draftProfileId) throw new Error("Connect to the original node before checking a Side Chat draft.");
    return withDraftSurface(sourceSessionId, surface => requireLocal(draftStore).readPendingSideChat(draftServerId, draftProfileId, sourceSessionId, surface));
  }, [draftStore, draftServerId, draftProfileId, withDraftSurface]);
  const savePendingSideChat = useCallback(async (sourceSessionId: string, expected: import("./model.js").PendingSideChatDraft | undefined, next: import("./model.js").PendingSideChatDraft | undefined) => {
    if (!draftServerId || !draftProfileId) throw new Error("Connect to the original node before saving a Side Chat draft.");
    return withDraftSurface(sourceSessionId, surface => requireLocal(draftStore).compareAndSetPendingSideChat(draftServerId, draftProfileId, sourceSessionId, expected, next, surface));
  }, [draftStore, draftServerId, draftProfileId, withDraftSurface]);
  const adoptPendingSideChat = useCallback<NonNullable<AppController["adoptPendingSideChat"]>>(async (record, receipt, appendToExisting, isCurrent) => {
    if (!draftServerId || !draftProfileId) throw new Error("Connect to the original node before restoring a Side Chat draft.");
    const childSessionId = receipt.sessionId, originalGeneration = BigInt(record.sourceGeneration);
    const sourceCurrent = () => {
      const source = snapshotRef.current.sessions.find(session => session.id === record.sourceSessionId);
      const child = snapshotRef.current.sessions.find(session => session.id === childSessionId);
      return isCurrent() && gatewayRef.current === artifactGateway && gatewayGenerationRef.current === linkGatewayGeneration
        && activeProfileRef.current?.serverId === draftServerId && activeProfileRef.current.id === draftProfileId
        && source?.backendId === record.backendId && source.targetId === record.targetId && source.generation >= originalGeneration
        && receipt.generation > 0n && child?.generation === receipt.generation && child.backendId === record.backendId && child.targetId === record.targetId
        && child.derivationOrigin?.kind === "fork" && child.derivationOrigin.sideChat === true && child.derivationOrigin.sourceSessionId === record.sourceSessionId;
    };
    if (!sourceCurrent()) return "stale" as const;
    return withDraftSurface(record.sourceSessionId, sourceSurface => withDraftSurface(childSessionId, childSurface =>
      requireLocal(draftStore).adoptPendingSideChat(draftServerId, draftProfileId, record, childSessionId, sourceSurface, childSurface, appendToExisting, sourceCurrent)));
  }, [draftStore, draftServerId, draftProfileId, withDraftSurface, artifactGateway, linkGatewayGeneration]);
  const rejectedFirstInputRecoverySequenceRef = useRef(0);
  const publishRecoveredDraft = useCallback((sessionId: string, recovered: Omit<NonNullable<ControllerState["rejectedFirstInputRecovery"]>, "sessionId" | "eventId">) => {
    const eventId = ++rejectedFirstInputRecoverySequenceRef.current;
    setState((current) => current.activeProfile !== undefined && current.activeProfile.serverId === draftServerId
      && current.activeProfile.id === draftProfileId
      && (current.route.kind === "session" || current.route.kind === "files")
      && current.route.sessionId === sessionId
      ? { ...current, rejectedFirstInputRecovery: { eventId, sessionId, ...recovered } }
      : current);
  }, [draftServerId, draftProfileId]);
  const restoreFirstInputDraft = useCallback<AppController["restoreFirstInputDraft"]>(async (sessionId, input) => {
    if (draftServerId === undefined || draftProfileId === undefined) throw new Error("Connect to Joko before restoring a task draft.");
    const recovered = await restoreRejectedComposerDraft({ readDraftSnapshot, saveDraftIfRevision }, sessionId, input);
    publishRecoveredDraft(sessionId, { input, ...recovered });
  }, [draftServerId, draftProfileId, readDraftSnapshot, saveDraftIfRevision, publishRecoveredDraft]);
  const messageEditDrafts = useMemo<AppController["messageEditDrafts"]>(() => {
    const inDraft = async <T,>(sessionId: string, run: (local: LocalState, serverId: string, profileId: string,
      surface: import("./local-state.js").SessionDraftSurface) => Promise<T>): Promise<T> => {
      if (draftServerId === undefined || draftProfileId === undefined) throw new Error("Connect to the original node to restore an edited message.");
      return withDraftSurface(sessionId, surface => run(requireLocal(draftStore), draftServerId, draftProfileId, surface));
    };
    return {
      read: sessionId => inDraft(sessionId, (local, serverId, profileId, surface) => local.readPendingMessageEdit(serverId, profileId, sessionId, surface)),
      stage: (sessionId, edit, revision) => inDraft(sessionId, (local, serverId, profileId, surface) =>
        local.stagePendingMessageEdit(serverId, profileId, sessionId, surface, edit, revision)),
      finish: async (sessionId, operationId, recover) => {
        const restored = await inDraft(sessionId, (local, serverId, profileId, surface) =>
          local.finishPendingMessageEdit(serverId, profileId, sessionId, surface, operationId, recover));
        if (restored !== undefined) publishRecoveredDraft(sessionId, restored);
      }
    };
  }, [draftStore, draftServerId, draftProfileId, withDraftSurface, publishRecoveredDraft]);
  const readPendingMessageFork = useCallback<AppController["readPendingMessageFork"]>(async (sessionId, eventId) => {
    if (!draftServerId || !draftProfileId) throw new Error("Connect to the original node before checking a message fork.");
    return withDraftSurface(sessionId, surface => requireLocal(draftStore).readPendingMessageFork(draftServerId, draftProfileId, sessionId, eventId, surface));
  }, [draftStore, draftServerId, draftProfileId, withDraftSurface]);
  const forkMessage = useCallback<AppController["forkMessage"]>(async (record, canDispatch, checkOnly = false) => {
    if (!draftServerId || !draftProfileId || !artifactGateway) throw new Error("Connect to the original node before forking a message.");
    const origin = activeProfileRef.current?.origin;
    let retired = false;
    const retire = () => { retired = true; };
    const current = () => !retired && gatewayRef.current === artifactGateway && gatewayGenerationRef.current === linkGatewayGeneration
      && activeProfileRef.current?.id === draftProfileId && activeProfileRef.current.serverId === draftServerId
      && activeProfileRef.current.origin === origin;
    const assertDispatch = () => { if (!current() || !canDispatch()) throw new Error("The original message fork window is no longer current."); };
    const unknown = (cause?: unknown) => new GatewayError("Check the original message fork before trying again.", { code: "MESSAGE_FORK_RESULT_UNKNOWN", cause });
    window.addEventListener("pagehide", retire, { once: true });
    try {
      return await withDraftSurface(record.sourceSessionId, async (sourceSurface) => {
        assertDispatch();
        const local = requireLocal(draftStore);
        if (!checkOnly && record.historyTarget && (!currentHistoryForkTarget(snapshotRef.current, record.historyTarget)
          || snapshotRef.current.sessions.find(candidate => candidate.id === record.sourceSessionId)?.historyForkSourceAllowed !== true)) {
          throw new GatewayError("The selected history fork Backend or model is unavailable.");
        }
        const pending = checkOnly
          ? await local.readPendingMessageFork(draftServerId, draftProfileId, record.sourceSessionId, record.eventId, sourceSurface)
          : await local.stageMessageFork(draftServerId, draftProfileId, record, sourceSurface);
        if (pending === undefined || checkOnly && pending.operationId !== record.operationId) throw unknown();
        const created = !checkOnly && pending.operationId === record.operationId;
        const finish = (child?: { readonly sessionId: string; readonly surface: import("./local-state.js").SessionDraftSurface }) =>
          local.finishMessageFork(draftServerId, draftProfileId, pending, sourceSurface, current, child);
        let dispatched = false;
        let outcome: Awaited<ReturnType<OrchestratorGateway["readMessageFork"]>>;
        try {
          outcome = created ? await artifactGateway.submitMessageFork(pending, () => { assertDispatch(); dispatched = true; })
            : await artifactGateway.readMessageFork(pending);
        } catch (error) {
          if (created && !dispatched && current()) { await finish(); throw error; }
          throw unknown(error);
        }
        if (!current() || outcome.state === "pending") throw unknown();
        if (outcome.state === "failed") {
          if (!outcome.stateMayHaveChanged) await finish();
          throw new Error(outcome.error);
        }
        const childId = outcome.sessionId;
        try {
          const adopted = pending.draft === undefined ? await finish() : await withDraftSurface(childId,
            surface => finish({ sessionId: childId, surface }));
          if (!adopted) throw unknown();
        } catch (error) { throw unknown(error); }
        return childId;
      });
    } finally { window.removeEventListener("pagehide", retire); }
  }, [draftStore, draftServerId, draftProfileId, artifactGateway, linkGatewayGeneration, withDraftSurface]);
  const listWorkspaceChangeSets = useCallback<AppController["listWorkspaceChangeSets"]>((workspaceId, sessionId) => {
    if (artifactGateway === undefined) return Promise.reject(new Error("Connect to Joko before reading workspace changes."));
    return artifactGateway.listWorkspaceChangeSets(workspaceId, sessionId);
  }, [artifactGateway]);
  const previewWorkspaceRewind = useCallback<AppController["previewWorkspaceRewind"]>((workspaceId, changeSetId, history) => {
    if (artifactGateway === undefined) return Promise.reject(new Error("Connect to Joko before previewing workspace changes."));
    return artifactGateway.previewWorkspaceRewind(workspaceId, changeSetId, history);
  }, [artifactGateway]);
  const executeWorkspaceRewind = useCallback<AppController["executeWorkspaceRewind"]>((workspaceId, previewId, changeSetId, dialogueOnly) => {
    if (artifactGateway === undefined) return Promise.reject(new Error("Connect to Joko before restoring workspace changes."));
    return artifactGateway.executeWorkspaceRewind(workspaceId, previewId, changeSetId, dialogueOnly);
  }, [artifactGateway]);
  const inputOwnerId = state.activeProfile?.serverId;
  const deviceNameApi = useMemo(() => {
    const original = (): OrchestratorGateway => {
      if (artifactGateway === undefined) throw new Error("Connect to Joko before managing device names.");
      return artifactGateway;
    };
    return {
      renameDevice: (...args: Parameters<OperationApi["renameDevice"]>) => original().renameDevice(...args),
      resetDeviceName: (...args: Parameters<OperationApi["resetDeviceName"]>) => original().resetDeviceName(...args),
      checkDeviceNameUpdate: (...args: Parameters<OperationApi["checkDeviceNameUpdate"]>) => original().checkDeviceNameUpdate(...args),
      hasPendingDeviceNameUpdate: (deviceId: string) => artifactGateway?.hasPendingDeviceNameUpdate(deviceId) ?? false
    };
  }, [artifactGateway]);
  const hostedAgentApi = useMemo(() => {
    const original = (): OrchestratorGateway => {
      if (artifactGateway === undefined || gatewayRef.current !== artifactGateway || gatewayGenerationRef.current !== linkGatewayGeneration || connectionStateRef.current !== "connected") {
        throw new Error("The model management connection changed.");
      }
      return artifactGateway;
    };
    return {
      getHostedAgentSettings: (...args: Parameters<OperationApi["getHostedAgentSettings"]>) => original().getHostedAgentSettings(...args),
      getHostedAgentCatalog: (...args: Parameters<OperationApi["getHostedAgentCatalog"]>) => original().getHostedAgentCatalog(...args),
      updateHostedAgentSettings: (...args: Parameters<OperationApi["updateHostedAgentSettings"]>) => original().updateHostedAgentSettings(...args)
    };
  }, [artifactGateway, linkGatewayGeneration]);
  const piReleases = useMemo(() => artifactGateway?.piReleaseApi?.(), [artifactGateway]);
  const remoteHostApi = useMemo(() => {
    const original = (): OrchestratorGateway => {
      if (artifactGateway === undefined) throw new Error("Connect to Joko before managing remote workspaces.");
      return artifactGateway;
    };
    return {
      updateTarget: async (...args: Parameters<OperationApi["updateTarget"]>) => original().updateTarget(...args),
      saveCredential: async (...args: Parameters<OperationApi["saveCredential"]>) => original().saveCredential(...args),
      getRemoteHostCapabilities: async (...args: Parameters<OperationApi["getRemoteHostCapabilities"]>) => original().getRemoteHostCapabilities(...args),
      listRemoteHosts: async (...args: Parameters<OperationApi["listRemoteHosts"]>) => original().listRemoteHosts(...args),
      listRemoteHostDirectories: async (...args: Parameters<OperationApi["listRemoteHostDirectories"]>) => original().listRemoteHostDirectories(...args),
      inspectRemoteHostDirectory: async (...args: Parameters<OperationApi["inspectRemoteHostDirectory"]>) => original().inspectRemoteHostDirectory(...args),
      watchRemoteHosts: (...args: Parameters<OperationApi["watchRemoteHosts"]>) => original().watchRemoteHosts(...args),
      refreshRemoteHostCatalog: async (...args: Parameters<OperationApi["refreshRemoteHostCatalog"]>) => original().refreshRemoteHostCatalog(...args),
      createRemoteHost: async (...args: Parameters<OperationApi["createRemoteHost"]>) => original().createRemoteHost(...args),
      updateRemoteHost: async (...args: Parameters<OperationApi["updateRemoteHost"]>) => original().updateRemoteHost(...args),
      deleteRemoteHost: async (...args: Parameters<OperationApi["deleteRemoteHost"]>) => original().deleteRemoteHost(...args),
      setRemoteHostAutoConnect: async (...args: Parameters<OperationApi["setRemoteHostAutoConnect"]>) => original().setRemoteHostAutoConnect(...args),
      connectRemoteHost: async (...args: Parameters<OperationApi["connectRemoteHost"]>) => original().connectRemoteHost(...args),
      disconnectRemoteHost: async (...args: Parameters<OperationApi["disconnectRemoteHost"]>) => original().disconnectRemoteHost(...args),
      testRemoteHostConnection: async (...args: Parameters<OperationApi["testRemoteHostConnection"]>) => original().testRemoteHostConnection(...args),
      listSetupSshEnrollments: artifactGateway?.listSetupSshEnrollments
        ? async (...args: Parameters<NonNullable<OperationApi["listSetupSshEnrollments"]>>) => original().listSetupSshEnrollments!(...args)
        : undefined,
      resolveSetupSshEnrollment: artifactGateway?.resolveSetupSshEnrollment
        ? async (...args: Parameters<NonNullable<OperationApi["resolveSetupSshEnrollment"]>>) => original().resolveSetupSshEnrollment!(...args)
        : undefined,
      clearRemoteHostTrust: async (...args: Parameters<OperationApi["clearRemoteHostTrust"]>) => original().clearRemoteHostTrust(...args),
      probeRemoteBackendRuntime: async (...args: Parameters<OperationApi["probeRemoteBackendRuntime"]>) => original().probeRemoteBackendRuntime(...args),
      installRemoteBackendRuntime: (...args: Parameters<OperationApi["installRemoteBackendRuntime"]>) => original().installRemoteBackendRuntime(...args),
      uninstallRemoteBackendRuntime: async (...args: Parameters<OperationApi["uninstallRemoteBackendRuntime"]>) => original().uninstallRemoteBackendRuntime(...args)
    };
  }, [artifactGateway]);
  const skillReadApi = useMemo(() => {
    const original = (): OrchestratorGateway => {
      if (artifactGateway === undefined) throw new Error("Connect to Joko before reading Skills.");
      return artifactGateway;
    };
    const current = (): OrchestratorGateway => {
      const source = original();
      if (gatewayRef.current !== source || gatewayGenerationRef.current !== linkGatewayGeneration
        || connectionStateRef.current !== "connected") throw new Error("The Skill connection is no longer current.");
      return source;
    };
    return {
      listSkills: async (...args: Parameters<OperationApi["listSkills"]>) => current().listSkills(...args),
      openSkill: async (...args: Parameters<OperationApi["openSkill"]>) => current().openSkill(...args),
      listSkillFiles: async (...args: Parameters<OperationApi["listSkillFiles"]>) => current().listSkillFiles(...args),
      readSkillFile: async (...args: Parameters<OperationApi["readSkillFile"]>) => current().readSkillFile(...args),
      getSkillDiff: async (...args: Parameters<OperationApi["getSkillDiff"]>) => current().getSkillDiff(...args),
      listSkillRecoveries: async (...args: Parameters<OperationApi["listSkillRecoveries"]>) => current().listSkillRecoveries(...args),
      closeSkill: async (...args: Parameters<OperationApi["closeSkill"]>) => original().closeSkill(...args)
    };
  }, [artifactGateway, linkGatewayGeneration]);
  const skillMarketReadApi = useMemo(() => {
    const original = (): OrchestratorGateway => {
      if (artifactGateway === undefined) throw new Error("Connect to Joko before reading the Skill market.");
      return artifactGateway;
    };
    const current = (): OrchestratorGateway => {
      const source = original();
      if (gatewayRef.current !== source || gatewayGenerationRef.current !== linkGatewayGeneration
        || connectionStateRef.current !== "connected") {
        throw new Error("The Skill market connection is no longer current.");
      }
      return source;
    };
    return {
      listSkillMarketSources: async (...args: Parameters<OperationApi["listSkillMarketSources"]>) => current().listSkillMarketSources(...args),
      getSkillPublicationPreview: async (...args: Parameters<OperationApi["getSkillPublicationPreview"]>) => current().getSkillPublicationPreview(...args),
      listSkillPublicationJobs: async (...args: Parameters<OperationApi["listSkillPublicationJobs"]>) => current().listSkillPublicationJobs(...args),
      getSkillPublicationJob: async (...args: Parameters<OperationApi["getSkillPublicationJob"]>) => current().getSkillPublicationJob(...args),
      listSkillMarketCatalog: async (...args: Parameters<OperationApi["listSkillMarketCatalog"]>) => current().listSkillMarketCatalog(...args),
      getSkillMarketEntry: async (...args: Parameters<OperationApi["getSkillMarketEntry"]>) => current().getSkillMarketEntry(...args),
      openSkillMarketPreview: async (...args: Parameters<OperationApi["openSkillMarketPreview"]>) => current().openSkillMarketPreview(...args),
      listSkillMarketPreviewFiles: async (...args: Parameters<OperationApi["listSkillMarketPreviewFiles"]>) => current().listSkillMarketPreviewFiles(...args),
      readSkillMarketPreviewFile: async (...args: Parameters<OperationApi["readSkillMarketPreviewFile"]>) => current().readSkillMarketPreviewFile(...args),
      closeSkillMarketPreview: async (...args: Parameters<OperationApi["closeSkillMarketPreview"]>) => original().closeSkillMarketPreview(...args)
    };
  }, [artifactGateway, linkGatewayGeneration]);
  const mcpApi = useMemo(() => {
    const original = (): OrchestratorGateway => {
      if (artifactGateway === undefined) throw new Error("Connect to Joko before configuring tools.");
      return artifactGateway;
    };
    return {
      saveMcpServer: async (...args: Parameters<OperationApi["saveMcpServer"]>) => original().saveMcpServer(...args),
      deleteMcpServer: async (...args: Parameters<OperationApi["deleteMcpServer"]>) => original().deleteMcpServer(...args),
      restartMcpServer: async (...args: Parameters<OperationApi["restartMcpServer"]>) => original().restartMcpServer(...args)
    };
  }, [artifactGateway]);
  const inputRecovery = useMemo(() => {
    const profile = state.activeProfile, client = artifactGateway;
    if (!profile || (state.connectionState !== "connected" && state.connectionState !== "offline")
      || state.sessionAccess !== undefined || state.taskSource?.kind === "joined" || !draftStore) return;
    return bindTaskInputRecovery(profile, draftStore, {
      surface: id => withDraftSurface(id, async surface => surface, "current-task"), current: taskGateway,
      read: (record, signal) => client?.readTaskInput?.(record, signal) ?? Promise.resolve("unconfirmed" as const),
      send: (id, draft, admission) => taskGateway().send(id, draft, admission),
      restored: publishRecoveredDraft
    }, { local: draftStore, ownsDraft: id => {
      const active = activeProfileRef.current;
      return !!active && extensionSettingsProfileKey(active) === extensionSettingsProfileKey(profile)
        && !partnerWindowOwnerRef.current && snapshotRef.current.sessions.find(item => item.id === id)?.ordinaryInputRecovery === true;
    }, sessionKey: (id, generation) => {
      const active = activeProfileRef.current, route = routeRef.current;
      if (!active || connectionStateRef.current !== "offline" || extensionSettingsProfileKey(active) !== extensionSettingsProfileKey(profile)
        || partnerWindowOwnerRef.current || (route.kind !== "session" && route.kind !== "files") || route.sessionId !== id
        || route.kind === "session" && (route.partnerId !== undefined || route.backgroundExtensionId !== undefined)) return;
      return offlineOrdinaryInputKey(snapshotRef.current, id, generation);
    } });
  }, [state.activeProfile, state.connectionState, state.sessionAccess, state.taskSource?.kind, artifactGateway, draftStore,
    withDraftSurface, taskGateway, publishRecoveredDraft]);
  useEffect(() => {
    if (pane) return;
    const profile = state.activeProfile, client = artifactGateway;
    if (!profile || !draftStore || !client?.readTaskInput || state.connectionState !== "connected"
      || state.sessionAccess !== undefined || state.taskSource?.kind === "joined" || partnerWindowOwnerRef.current) return;
    const owner = extensionSettingsProfileKey(profile), lifetime = new AbortController();
    const active = () => !lifetime.signal.aborted && connectionStateRef.current === "connected" && !partnerWindowOwnerRef.current
      && activeProfileRef.current && extensionSettingsProfileKey(activeProfileRef.current) === owner
      && gatewayRef.current === client && gatewayGenerationRef.current === linkGatewayGeneration;
    let presentationChannel: BroadcastChannel | undefined;
    try { if (typeof BroadcastChannel === "function") presentationChannel = new BroadcastChannel("joko:task-creation-presentation"); } catch { /* Local replay also presents its own receipts. */ }
    const present = (operationId: string, sessionId?: string, accepted?: boolean) => {
      if (!active()) return;
      taskCreationPresentationRef.current.get(`${owner}\u0000${operationId}`)?.(sessionId, accepted);
    };
    presentationChannel?.addEventListener("message", (event: MessageEvent<unknown>) => {
      if (!Array.isArray(event.data)) return;
      const [pairing, operationId, sessionId, generation, mutationDigest] = event.data as unknown[];
      if (!active() || pairing !== owner || typeof operationId !== "string"
        || !taskCreationPresentationRef.current.has(`${owner}\u0000${operationId}`)) return;
      if (event.data.length === 2) { present(operationId); return; }
      if (typeof sessionId !== "string" || typeof generation !== "bigint" || generation < 1n
        || typeof mutationDigest !== "string" || !/^[0-9a-f]{64}$/u.test(mutationDigest)) return;
      // Another window can wake the initiating editor. Only the authenticated receipt can consume its paired draft.
      void client.readTaskInput!({ operationId, sessionId, generation, mutationDigest }, lifetime.signal).then(outcome => {
        if (outcome === "accepted" || outcome === "rejected") present(operationId, sessionId, outcome === "accepted");
      }).catch(() => undefined);
    });
    let timer: ReturnType<typeof setTimeout> | undefined, running = false, requested = false, delay = 2000;
    const run = async () => {
      if (!active()) return;
      if (running) { requested = true; return; }
      running = true;
      const createRetry = await (client.prepareQueuedTaskCreation && client.readQueuedTaskCreation && client.submitQueuedTaskCreation && client.cancelQueuedTaskCreation
        && replayQueuedTaskCreations(draftStore, profile, lifetime.signal, {
        preparationApi: client,
        current: () => !!active(),
        targetCurrent: row => row.dialogueTargetOperationId
          ? offlineDialogueBackendKey(snapshotRef.current, row.backendId) === row.targetKey && (!row.destination
            || offlineDialogueDestination(snapshotRef.current, row.destination.id, row.backendId)?.key === row.destination.key)
          : offlineCreationTargetKey(snapshotRef.current, row.draft.targetId) === row.targetKey && (!row.destination
            || offlineCreationTargetKey(snapshotRef.current, row.destination.id) === row.destination.key),
        firstInputKey: (row, binding) => snapshotRef.current.sessions.some(item => item.id === binding.sessionId && item.generation === binding.generation
          && item.backendId === binding.backendId && item.targetId === queuedCreationDraft(row)?.targetId)
          ? offlineOrdinaryInputKey(snapshotRef.current, binding.sessionId, binding.generation) : undefined,
        worktreeNamingEnabled: async () => preferencesRef.current.worktreeModelNaming === true
          && (await draftStore.readPreferences())?.worktreeModelNaming === true,
        ...(client.suggestWorktreeName && { suggestWorktreeName: client.suggestWorktreeName.bind(client) }),
        prepare: (draft, signal) => client.prepareQueuedTaskCreation!(draft, signal),
        ...(client.resolveQueuedDialogue ? { resolveDialogue: (row, signal) => client.resolveQueuedDialogue!(row, signal) } : {}),
        ...(client.resolveQueuedLinkedWorktree ? { resolveLinkedWorktree: (row, signal) => client.resolveQueuedLinkedWorktree!(row, signal) } : {}),
        read: (row, signal) => client.readQueuedTaskCreation!(row, signal),
        submit: (row, signal) => client.submitQueuedTaskCreation!(row, signal),
        cancel: (row, signal) => client.cancelQueuedTaskCreation!(row, signal),
        settled: (row, id) => {
          present(row.operationId, id);
          if (!id && active()) presentationChannel?.postMessage([owner, row.operationId]);
        }
      }).catch(() => true));
      const inputRetry = await replayOfflineTaskInputs(draftStore, profile, lifetime.signal, {
        current: record => !!active() && offlineOrdinaryInputKey(snapshotRef.current, record.sessionId, record.generation) === record.offline?.sessionKey,
        read: (record, signal) => client.readTaskInput!(record, signal),
        send: (id, draft, admission) => client.send(id, draft, admission),
        restored: publishRecoveredDraft,
        settled: (record, accepted) => {
          present(record.operationId, record.sessionId, accepted);
          if (active()) presentationChannel?.postMessage(record.mutationDigest
            ? [owner, record.operationId, record.sessionId, record.generation, record.mutationDigest]
            : [owner, record.operationId]);
        }
      }).catch(() => true);
      running = false;
      if (active() && (createRetry || inputRetry || requested)) {
        timer = setTimeout(run, requested ? 200 : delay);
        delay = requested ? 2000 : Math.min(delay * 2, 60_000);
      }
      requested = false;
    };
    const wake = () => { clearTimeout(timer); delay = 2000; timer = setTimeout(run, 200); };
    wake();
    window.addEventListener("online", wake);
    window.addEventListener("focus", wake);
    draftStore.queuedTaskCreationChanges.addEventListener("change", wake);
    return () => {
      lifetime.abort(); clearTimeout(timer); presentationChannel?.close();
      window.removeEventListener("online", wake);
      window.removeEventListener("focus", wake);
      draftStore.queuedTaskCreationChanges.removeEventListener("change", wake);
    };
  }, [state.activeProfile, state.connectionState, state.sessionAccess, state.taskSource?.kind, artifactGateway, draftStore,
    linkGatewayGeneration, publishRecoveredDraft]);
  const inputApi = useMemo(() => {
    const original = (): OrchestratorGateway => {
      if (paneRef.current && !paneRef.current.binding.isCurrent()) throw new Error("The original Partner connection changed.");
      if (artifactGateway === undefined) throw new Error("Connect to Joko before submitting task input.");
      return artifactGateway;
    };
    return {
      refresh: async () => original().refresh(),
      listSessionArtifacts: async (...args: Parameters<OperationApi["listSessionArtifacts"]>) => original().listSessionArtifacts(...args),
      listArtifactReferenceCatalog: async (...args: Parameters<OperationApi["listArtifactReferenceCatalog"]>) => original().listArtifactReferenceCatalog(...args),
      readSessionArtifact: async (...args: Parameters<OperationApi["readSessionArtifact"]>) => original().readSessionArtifact(...args),
      inputRecovery,
      send: async (...args: Parameters<OperationApi["send"]>) => inputRecovery && args[2].messageEdit === undefined
        ? inputRecovery.send(...args) : original().send(...args),
      readFailedInputModel: (...args: Parameters<NonNullable<OperationApi["readFailedInputModel"]>>) => original().readFailedInputModel!(...args),
      confirmMessageEdit: async (...args: Parameters<OperationApi["confirmMessageEdit"]>) => original().confirmMessageEdit(...args),
      sendRichAnswer: async (...args: Parameters<OperationApi["sendRichAnswer"]>) => original().sendRichAnswer(...args),
      createTarget: async (...args: Parameters<OperationApi["createTarget"]>) => original().createTarget(...args),
      prepareContactsDialogue: async (...args: Parameters<OrchestratorGateway["prepareContactsDialogue"]>) => original().prepareContactsDialogue(...args),
      prepareTeamDialogue: async (...args: Parameters<NonNullable<OrchestratorGateway["prepareTeamDialogue"]>>) => original().prepareTeamDialogue!(...args),
      createRemoteTarget: async (...args: Parameters<OperationApi["createRemoteTarget"]>) => original().createRemoteTarget(...args),
      createDevicePeerTarget: async (...args: Parameters<OperationApi["createDevicePeerTarget"]>) => original().createDevicePeerTarget(...args),
      listDevicePeers: async (...args: Parameters<OperationApi["listDevicePeers"]>) => original().listDevicePeers(...args),
      listDevicePeerRecentDirectories: async (...args: Parameters<OperationApi["listDevicePeerRecentDirectories"]>) => original().listDevicePeerRecentDirectories(...args),
      listDevicePeerDirectories: async (...args: Parameters<OperationApi["listDevicePeerDirectories"]>) => original().listDevicePeerDirectories(...args),
      inspectDevicePeerDirectory: async (...args: Parameters<OperationApi["inspectDevicePeerDirectory"]>) => original().inspectDevicePeerDirectory(...args),
      listProjectDirectories: async (...args: Parameters<OperationApi["listProjectDirectories"]>) => original().listProjectDirectories(...args),
      prepareTargetWorkspace: async (...args: Parameters<OperationApi["prepareTargetWorkspace"]>) => original().prepareTargetWorkspace(...args),
      listCommands: async (...args: Parameters<OperationApi["listCommands"]>) => original().listCommands(...args),
      getObjective: async (...args: Parameters<OperationApi["getObjective"]>) => original().getObjective(...args),
      watchObjective: (...args: Parameters<OperationApi["watchObjective"]>) => original().watchObjective(...args),
      setObjective: async (...args: Parameters<OperationApi["setObjective"]>) => original().setObjective(...args),
      updateObjective: async (...args: Parameters<OperationApi["updateObjective"]>) => original().updateObjective(...args),
      pauseObjective: async (...args: Parameters<OperationApi["pauseObjective"]>) => original().pauseObjective(...args),
      resumeObjective: async (...args: Parameters<OperationApi["resumeObjective"]>) => original().resumeObjective(...args),
      clearObjective: async (...args: Parameters<OperationApi["clearObjective"]>) => original().clearObjective(...args),
      startSkillLearning: async (...args: Parameters<OperationApi["startSkillLearning"]>) => original().startSkillLearning(...args),
      createSession: async (draft: NewSessionDraft) => original().createSession(sessionDraftWithPersonalization(
        draft,
        personalizationPromptForOwner(preferencesRef.current.personalizationPrompts, inputOwnerId)
      )),
      readSessionPreparation: (...args: Parameters<NonNullable<OperationApi["readSessionPreparation"]>>) => original().readSessionPreparation!(...args),
      prewarmSession: (...args: Parameters<NonNullable<OperationApi["prewarmSession"]>>) => original().prewarmSession!(...args),
      discardProvisionalSession: (...args: Parameters<NonNullable<OperationApi["discardProvisionalSession"]>>) => original().discardProvisionalSession!(...args)
    };
  }, [artifactGateway, inputOwnerId, inputRecovery]);
  const voiceApi = useMemo(() => {
    const original = () => { if (artifactGateway === undefined) throw new Error("Connect to Joko before using voice input."); return artifactGateway; };
    return {
      getVoiceInputCapabilities: (...args: Parameters<OperationApi["getVoiceInputCapabilities"]>) => original().getVoiceInputCapabilities(...args),
      getVoiceInputDictionary: (...args: Parameters<OperationApi["getVoiceInputDictionary"]>) => original().getVoiceInputDictionary(...args),
      watchVoiceInputDictionary: (...args: Parameters<OperationApi["watchVoiceInputDictionary"]>) => original().watchVoiceInputDictionary(...args),
      getVoiceInputDictionaryPeerStatus: (...args: Parameters<OperationApi["getVoiceInputDictionaryPeerStatus"]>) => original().getVoiceInputDictionaryPeerStatus(...args),
      watchVoiceInputDictionaryPeerStatus: (...args: Parameters<OperationApi["watchVoiceInputDictionaryPeerStatus"]>) => original().watchVoiceInputDictionaryPeerStatus(...args),
      grantVoiceInputDictionaryPeer: (...args: Parameters<OperationApi["grantVoiceInputDictionaryPeer"]>) => original().grantVoiceInputDictionaryPeer(...args),
      revokeVoiceInputDictionaryPeer: (...args: Parameters<OperationApi["revokeVoiceInputDictionaryPeer"]>) => original().revokeVoiceInputDictionaryPeer(...args),
      syncVoiceInputDictionaryNow: (...args: Parameters<OperationApi["syncVoiceInputDictionaryNow"]>) => original().syncVoiceInputDictionaryNow(...args),
      configureVoiceInputDictionaryListener: (...args: Parameters<OperationApi["configureVoiceInputDictionaryListener"]>) => original().configureVoiceInputDictionaryListener(...args),
      getVoiceInputDictionaryPeerInvitation: (...args: Parameters<OperationApi["getVoiceInputDictionaryPeerInvitation"]>) => original().getVoiceInputDictionaryPeerInvitation(...args),
      grantVoiceInputDictionaryDirectPeer: (...args: Parameters<OperationApi["grantVoiceInputDictionaryDirectPeer"]>) => original().grantVoiceInputDictionaryDirectPeer(...args),
      clearVoiceInputDictionaryPeerRoute: (...args: Parameters<OperationApi["clearVoiceInputDictionaryPeerRoute"]>) => original().clearVoiceInputDictionaryPeerRoute(...args),
      setVoiceInputDictionarySyncEnabled: (...args: Parameters<OperationApi["setVoiceInputDictionarySyncEnabled"]>) => original().setVoiceInputDictionarySyncEnabled(...args),
      addVoiceInputDictionaryTerms: (...args: Parameters<OperationApi["addVoiceInputDictionaryTerms"]>) => original().addVoiceInputDictionaryTerms(...args),
      editVoiceInputDictionaryEntry: (...args: Parameters<OperationApi["editVoiceInputDictionaryEntry"]>) => original().editVoiceInputDictionaryEntry(...args),
      deleteVoiceInputDictionaryEntry: (...args: Parameters<OperationApi["deleteVoiceInputDictionaryEntry"]>) => original().deleteVoiceInputDictionaryEntry(...args),
      applyVoiceInputDictionaryLearning: (...args: Parameters<OperationApi["applyVoiceInputDictionaryLearning"]>) => original().applyVoiceInputDictionaryLearning(...args),
      adviseVoiceInputDictionaryEdit: (...args: Parameters<OperationApi["adviseVoiceInputDictionaryEdit"]>) => original().adviseVoiceInputDictionaryEdit(...args),
      startVoiceInput: (...args: Parameters<OperationApi["startVoiceInput"]>) => original().startVoiceInput(...args),
      appendVoiceAudio: (...args: Parameters<OperationApi["appendVoiceAudio"]>) => original().appendVoiceAudio(...args),
      stopVoiceInput: (...args: Parameters<OperationApi["stopVoiceInput"]>) => original().stopVoiceInput(...args),
      cancelVoiceInput: (...args: Parameters<OperationApi["cancelVoiceInput"]>) => original().cancelVoiceInput(...args),
      getVoiceInputSession: (...args: Parameters<OperationApi["getVoiceInputSession"]>) => original().getVoiceInputSession(...args)
    };
  }, [artifactGateway]);
  const providerLoginApi = useMemo(() => {
    const original = (): OrchestratorGateway => {
      if (artifactGateway === undefined || gatewayRef.current !== artifactGateway
        || gatewayGenerationRef.current !== linkGatewayGeneration || connectionStateRef.current !== "connected") {
        throw new Error("The provider authorization source is no longer current.");
      }
      return artifactGateway;
    };
    return {
      beginProviderLogin: async (...args: Parameters<OperationApi["beginProviderLogin"]>) => original().beginProviderLogin(...args),
      getProviderLoginFlow: async (...args: Parameters<OperationApi["getProviderLoginFlow"]>) => original().getProviderLoginFlow(...args),
      submitProviderLoginInput: async (...args: Parameters<OperationApi["submitProviderLoginInput"]>) => original().submitProviderLoginInput(...args),
      cancelProviderLogin: async (...args: Parameters<OperationApi["cancelProviderLogin"]>) => original().cancelProviderLogin(...args)
    };
  }, [artifactGateway, linkGatewayGeneration]);
  const sshKeyApi = useMemo(() => {
    const original = (): OrchestratorGateway => {
      if (artifactGateway === undefined || gatewayRef.current !== artifactGateway
        || gatewayGenerationRef.current !== linkGatewayGeneration || connectionStateRef.current !== "connected") {
        throw new Error("The SSH key service connection is no longer current.");
      }
      return artifactGateway;
    };
    return {
      listSshKeys: async (...args: Parameters<OperationApi["listSshKeys"]>) => original().listSshKeys(...args),
      generateSshKey: async (...args: Parameters<OperationApi["generateSshKey"]>) => original().generateSshKey(...args),
      addSshKeyToAgent: async (...args: Parameters<OperationApi["addSshKeyToAgent"]>) => original().addSshKeyToAgent(...args),
      readSshPublicKey: async (...args: Parameters<OperationApi["readSshPublicKey"]>) => original().readSshPublicKey(...args),
      getSshKeyInstallCommand: async (...args: Parameters<OperationApi["getSshKeyInstallCommand"]>) => original().getSshKeyInstallCommand(...args)
    };
  }, [artifactGateway, linkGatewayGeneration]);
  const usageApi = useMemo(() => ({
    getUsageReport: async (...args: Parameters<OperationApi["getUsageReport"]>) => {
      if (artifactGateway === undefined || gatewayRef.current !== artifactGateway
        || gatewayGenerationRef.current !== linkGatewayGeneration || connectionStateRef.current !== "connected") {
        throw new Error("The usage history connection is no longer current.");
      }
      return artifactGateway.getUsageReport(...args);
    }
  }), [artifactGateway, linkGatewayGeneration]);
  const terminalApi = useMemo(() => {
    const original = () => { if (artifactGateway === undefined) throw new Error("Connect to Joko before using a terminal."); return artifactGateway; };
    return {
      getTerminalCapabilities: (...args: Parameters<OperationApi["getTerminalCapabilities"]>) => original().getTerminalCapabilities(...args),
      listTerminals: (...args: Parameters<OperationApi["listTerminals"]>) => original().listTerminals(...args),
      createTerminal: (...args: Parameters<OperationApi["createTerminal"]>) => original().createTerminal(...args),
      getTerminal: (...args: Parameters<OperationApi["getTerminal"]>) => original().getTerminal(...args),
      watchTerminal: (...args: Parameters<OperationApi["watchTerminal"]>) => original().watchTerminal(...args),
      updateTerminalAppearance: (...args: Parameters<OperationApi["updateTerminalAppearance"]>) => original().updateTerminalAppearance(...args),
      writeTerminal: (...args: Parameters<OperationApi["writeTerminal"]>) => original().writeTerminal(...args),
      resizeTerminal: (...args: Parameters<OperationApi["resizeTerminal"]>) => original().resizeTerminal(...args),
      restartTerminal: (...args: Parameters<OperationApi["restartTerminal"]>) => original().restartTerminal(...args),
      closeTerminal: (...args: Parameters<OperationApi["closeTerminal"]>) => original().closeTerminal(...args)
    };
  }, [artifactGateway]);
  const readWorkspaceFile = useCallback<AppController["readWorkspaceFile"]>(async (workspaceId, path) => {
    if (artifactGateway === undefined) throw new Error("Connect to Joko before reading a workspace file.");
    return artifactGateway.readWorkspaceFile(workspaceId, path);
  }, [artifactGateway]);
  const downloadWorkspaceFile = useCallback<NonNullable<AppController["downloadWorkspaceFile"]>>((...args) => {
    if (artifactGateway?.downloadWorkspaceFile === undefined) {
      return Promise.reject(new Error("Workspace file download is unavailable for this connection."));
    }
    return artifactGateway.downloadWorkspaceFile(...args);
  }, [artifactGateway]);
  const readWorkspaceSpreadsheetPreview = useCallback<AppController["readWorkspaceSpreadsheetPreview"]>(async (workspaceId, relativePath, options, signal) => {
    if (artifactGateway === undefined) throw new Error("Connect to Joko before reading a workspace spreadsheet.");
    return artifactGateway.readWorkspaceSpreadsheetPreview(workspaceId, relativePath, options, signal);
  }, [artifactGateway]);
  const downloadWorkspaceDirectory = useCallback<NonNullable<AppController["downloadWorkspaceDirectory"]>>((...args) => {
    if (artifactGateway?.downloadWorkspaceDirectory === undefined) {
      return Promise.reject(new Error("Workspace directory download is unavailable for this connection."));
    }
    return artifactGateway.downloadWorkspaceDirectory(...args);
  }, [artifactGateway]);
  const readWorkspaceHtmlSnapshot = useCallback<AppController["readWorkspaceHtmlSnapshot"]>((...args) => {
    if (artifactGateway === undefined) return Promise.reject(new Error("Connect to Joko before reading HTML."));
    return artifactGateway.readWorkspaceHtmlSnapshot(...args);
  }, [artifactGateway]);
  const getArtifactUrl = useCallback(async (blobId: string): Promise<string> => {
    if (artifactGateway === undefined) throw new Error("Connect to Joko before loading an artifact.");
    return artifactGateway.getArtifactUrl(blobId);
  }, [artifactGateway]);
  const acquireArtifactUrl = useCallback<AppController["acquireArtifactUrl"]>((blobId) => artifactGateway?.acquireArtifactUrl(blobId)
    ?? { url: Promise.reject(new Error("Connect to Joko before loading an artifact.")), release: () => undefined }, [artifactGateway]);
  const releaseArtifactUrl = useCallback((blobId: string): void => artifactGateway?.releaseArtifactUrl(blobId), [artifactGateway]);
  const downloadArtifact = useCallback<AppController["downloadArtifact"]>(async (blobId, fileName, context) => {
    context.signal.throwIfAborted();
    if (artifactGateway === undefined) throw new Error("Connect to Joko before downloading an artifact.");
    return artifactGateway.downloadArtifact(blobId, fileName, context);
  }, [artifactGateway]);
  const copyArtifactFile = useCallback<AppController["copyArtifactFile"]>(async (blobId, fileName, byteSize, context) => {
    context.signal.throwIfAborted();
    if (artifactGateway === undefined) throw new Error("Connect to Joko before copying an artifact file.");
    return artifactGateway.copyArtifactFile(blobId, fileName, byteSize, context);
  }, [artifactGateway]);
  const openArtifactFile = useCallback<AppController["openArtifactFile"]>(async (blobId, fileName, byteSize, context) => {
    context.signal.throwIfAborted();
    if (artifactGateway === undefined) throw new Error("Connect to Joko before opening an artifact file.");
    return artifactGateway.openArtifactFile(blobId, fileName, byteSize, context);
  }, [artifactGateway]);
  const openArtifactFileWithApplication = useCallback<AppController["openArtifactFileWithApplication"]>(async (
    blobId, fileName, byteSize, list, application, context
  ) => {
    context.signal.throwIfAborted();
    if (artifactGateway === undefined) throw new Error("Connect to Joko before opening an artifact file.");
    return artifactGateway.openArtifactFileWithApplication(blobId, fileName, byteSize, list, application, context);
  }, [artifactGateway]);
  const revealArtifactSource = useCallback<AppController["revealArtifactSource"]>(async (sessionId, artifactId, context) => {
    context.signal.throwIfAborted();
    if (artifactGateway === undefined) throw new Error("Connect to Joko before revealing an Artifact source.");
    return artifactGateway.revealArtifactSource(sessionId, artifactId, context);
  }, [artifactGateway]);
  const exportSession = useCallback<AppController["exportSession"]>(async (sessionId, context) => {
    context.signal.throwIfAborted();
    if (artifactGateway === undefined) throw new Error("Connect to Joko before exporting a task.");
    return artifactGateway.exportSession(sessionId, context);
  }, [artifactGateway]);
  const exportPortableSession = useCallback<AppController["exportPortableSession"]>(async (session, options, context) => {
    context.signal.throwIfAborted();
    if (artifactGateway === undefined) throw new Error("Connect to Joko before exporting a task.");
    return artifactGateway.exportPortableSession(session, options, context);
  }, [artifactGateway]);
  const updateAuxiliaryTextSettings = useCallback<AppController["updateAuxiliaryTextSettings"]>(async (models, expectedRevision) => {
    if (artifactGateway === undefined) throw new Error("Connect to Joko before updating auxiliary text settings.");
    return artifactGateway.updateAuxiliaryTextSettings(models, expectedRevision);
  }, [artifactGateway]);
  const saveProvider = useCallback<AppController["saveProvider"]>(async (draft, signal) => {
    if (artifactGateway === undefined || gatewayRef.current !== artifactGateway
      || gatewayGenerationRef.current !== linkGatewayGeneration || connectionStateRef.current !== "connected") {
      throw new Error("The Provider configuration connection is no longer current.");
    }
    return artifactGateway.saveProvider(draft, signal);
  }, [artifactGateway, linkGatewayGeneration]);
  const reviewProviderUpdate = useCallback<NonNullable<AppController["reviewProviderUpdate"]>>(async (draft, signal) => {
    if (artifactGateway?.reviewProviderUpdate === undefined || gatewayRef.current !== artifactGateway
      || gatewayGenerationRef.current !== linkGatewayGeneration || connectionStateRef.current !== "connected") {
      throw new Error("The Provider configuration connection is no longer current.");
    }
    return artifactGateway.reviewProviderUpdate(draft, signal);
  }, [artifactGateway, linkGatewayGeneration]);
  const reviewProviderRemoval = useCallback<NonNullable<AppController["reviewProviderRemoval"]>>(async (providerId, backendId, signal) => {
    if (artifactGateway?.reviewProviderRemoval === undefined || gatewayRef.current !== artifactGateway
      || gatewayGenerationRef.current !== linkGatewayGeneration || connectionStateRef.current !== "connected") {
      throw new Error("The Provider configuration connection is no longer current.");
    }
    return artifactGateway.reviewProviderRemoval(providerId, backendId, signal);
  }, [artifactGateway, linkGatewayGeneration]);
  const previewProviderModels = useCallback<NonNullable<AppController["previewProviderModels"]>>(async (runtime, secret, signal) => {
    if (artifactGateway?.previewProviderModels === undefined || gatewayRef.current !== artifactGateway
      || gatewayGenerationRef.current !== linkGatewayGeneration || connectionStateRef.current !== "connected") {
      throw new Error("The Provider configuration connection is no longer current.");
    }
    return artifactGateway.previewProviderModels(runtime, secret, signal);
  }, [artifactGateway, linkGatewayGeneration]);
  const testProviderDraftConnection = useCallback<NonNullable<AppController["testProviderDraftConnection"]>>(async (runtime, secret, modelId, signal) => {
    if (artifactGateway?.testProviderDraftConnection === undefined || gatewayRef.current !== artifactGateway
      || gatewayGenerationRef.current !== linkGatewayGeneration || connectionStateRef.current !== "connected") {
      throw new Error("The Provider configuration connection is no longer current.");
    }
    return artifactGateway.testProviderDraftConnection(runtime, secret, modelId, signal);
  }, [artifactGateway, linkGatewayGeneration]);
  const testProviderConnection = useCallback<NonNullable<AppController["testProviderConnection"]>>(async (backendId, providerId, modelId, signal) => {
    if (artifactGateway?.testProviderConnection === undefined || gatewayRef.current !== artifactGateway
      || gatewayGenerationRef.current !== linkGatewayGeneration || connectionStateRef.current !== "connected") {
      throw new Error("The Provider configuration connection is no longer current.");
    }
    return artifactGateway.testProviderConnection(backendId, providerId, modelId, signal);
  }, [artifactGateway, linkGatewayGeneration]);
  const localProviderImport = useMemo<AppController["localProviderImport"]>(() => {
    const scanFn = artifactGateway?.scanLocalProviderConfigs;
    const editFn = artifactGateway?.editLocalProviderImport;
    const confirmFn = artifactGateway?.confirmLocalProviderImport;
    const cancelFn = artifactGateway?.cancelLocalProviderImport;
    if (!artifactGateway || !scanFn || !editFn || !confirmFn || !cancelFn) return undefined;
    const assertCurrent = () => {
      if (gatewayRef.current !== artifactGateway || gatewayGenerationRef.current !== linkGatewayGeneration || connectionStateRef.current !== "connected") {
        throw new Error("The Provider configuration connection is no longer current.");
      }
    };
    return {
      scan: async (signal) => { assertCurrent(); return scanFn.call(artifactGateway, signal); },
      edit: async (importId, input, signal) => { assertCurrent(); return editFn.call(artifactGateway, importId, input, signal); },
      confirm: async (importId, signal) => { assertCurrent(); return confirmFn.call(artifactGateway, importId, signal); },
      cancel: async (importId) => {
        if (gatewayRef.current !== artifactGateway || gatewayGenerationRef.current !== linkGatewayGeneration || connectionStateRef.current !== "connected") return;
        await cancelFn.call(artifactGateway, importId);
      }
    };
  }, [artifactGateway, linkGatewayGeneration]);
  const getCollaborationDirectory = useCallback<AppController["getCollaborationDirectory"]>(async (signal) => {
    signal?.throwIfAborted();
    if (artifactGateway === undefined || gatewayRef.current !== artifactGateway
      || gatewayGenerationRef.current !== linkGatewayGeneration || connectionStateRef.current !== "connected") {
      throw new Error("The collaboration connection is no longer current.");
    }
    const directory = await artifactGateway.getCollaborationDirectory(signal);
    signal?.throwIfAborted();
    if (gatewayRef.current !== artifactGateway || gatewayGenerationRef.current !== linkGatewayGeneration
      || connectionStateRef.current !== "connected") {
      throw new Error("The collaboration connection is no longer current.");
    }
    return directory;
  }, [artifactGateway, linkGatewayGeneration]);
  const getMessagingSettings = useCallback<AppController["getMessagingSettings"]>(async (signal, directory) => {
    signal?.throwIfAborted();
    const assertCurrent = () => {
      if (artifactGateway === undefined || gatewayRef.current !== artifactGateway
        || gatewayGenerationRef.current !== linkGatewayGeneration || connectionStateRef.current !== "connected") {
        throw new Error("The messaging connection is no longer current.");
      }
      return artifactGateway;
    };
    const settings = await assertCurrent().getMessagingSettings(signal, directory);
    signal?.throwIfAborted();
    assertCurrent();
    return settings;
  }, [artifactGateway, linkGatewayGeneration]);
  const predictNextPrompt = useCallback<AppController["predictNextPrompt"]>(async (sessionId, expectedLastActivityAt, expectedGeneration, signal) => {
    signal.throwIfAborted();
    if (artifactGateway === undefined) throw new Error("Connect to Joko before requesting a prompt recommendation.");
    return artifactGateway.predictNextPrompt(sessionId, expectedLastActivityAt, expectedGeneration, signal);
  }, [artifactGateway]);
  const deviceAuthorization = useMemo<DeviceAuthorizationPort>(() => {
    const storage = { read: () => requireLocal(localRef.current).readDeviceAuthorization(),
      readTransportRequest: () => requireLocal(localRef.current).readDeviceTransportRequest(),
      writeTransportRequest: (draft: import('@joko/connection-transport/device-authorization').DeviceTransportRequestDraft | undefined) => requireLocal(localRef.current).writeDeviceTransportRequest(draft),
      write: (draft: import('@joko/connection-transport/device-authorization').DeviceAuthorizationDraft | undefined) => requireLocal(localRef.current).writeDeviceAuthorization(draft),
      exclusive: async <T,>(action: () => Promise<T>): Promise<T> => {
        if (!navigator.locks) throw new Error('Protected device requests require a secure browser with Web Locks support.');
        return await navigator.locks.request('joko.device-authorization-request-v1', action);
      } };
    const receiver = new DeviceAuthorizationReceiver(storage, { uuid: randomUuid,
      secret: () => [...crypto.getRandomValues(new Uint8Array(32))].map(byte => byte.toString(16).padStart(2, '0')).join(''),
      digest: value => sha256Hex(new TextEncoder().encode(value).buffer) },
      invitation => createConnectTransport({ baseUrl: invitation.origin, endpointPublicKey: invitation.endpointPublicKey, endpointTransport: invitation.endpointTransport,
        transportKind: invitation.endpointTransport?.kind ?? 'https', useBinaryFormat: true, isolateFailures: true }));
    return {
      transportRequest: (kind, signal) => receiver.transportRequest(kind, signal),
      pendingTransportRequest: signal => receiver.pendingTransportRequest(signal),
      cancelTransportRequest: (requestId, signal) => receiver.cancelTransportRequest(requestId, signal),
      resolveTarget: (link, code, signal) => receiver.resolveTarget(link, code, signal),
      entries: async (link, signal) => (await receiver.entries(link, signal)).filter(entry => webEntrySupported(entry.kind)),
      start: (link, name, signal, entryId) => {
        const invitation = parseDeviceInvitation(link);
        if (profilesRef.current.some(profile => (profile.origin === invitation.origin || profile.serverId === invitation.serverId)
          && profile.endpointPublicKey !== undefined && profile.endpointPublicKey !== invitation.endpointPublicKey)) throw new Error('The invited identity conflicts with a saved node. Verify it before continuing.');
        return receiver.start(link, name, window.jokoDesktop ? DeviceKind.DESKTOP : DeviceKind.WEB, window.jokoDesktop ? 'desktop' : 'web', signal, entryId);
      },
      refresh: signal => receiver.refresh(signal), cancel: signal => receiver.cancel(signal),
      discard: allowUnconfirmed => receiver.discard(allowUnconfirmed),
      finish: async (signal, automatic) => {
        const generation = gatewayGenerationRef.current;
        const assertCurrent = () => { signal?.throwIfAborted(); if (generation !== gatewayGenerationRef.current) throw new Error('The connection changed. Resume the original request from Add Joko node.'); };
        const { draft, authorization } = await receiver.claim(signal); assertCurrent();
        const connection = authorization.connection!;
        const profile: ConnectionProfile = { id: connection.connectionProfileId, deviceId: connection.deviceId,
          serverId: draft.invitation.serverId, name: connection.displayName, origin: draft.invitation.origin,
          endpointPublicKey: draft.invitation.endpointPublicKey, transportKind: draft.endpointTransport?.kind ?? 'https' };
        await requireLocal(localRef.current).saveProfile(profile, draft.authKey); assertCurrent();
        const local = requireLocal(localRef.current);
        const selectedEntryId = draft.entryId ? await local.withConnectionEntryLock(profile.id, async () => {
          const owner = webEntryOwner(profile), saved = await local.readConnectionEntries(profile) ?? initialConnectionEntries(owner, profile);
          const active = activeConnectionEntry(saved, profile);
          if (!active) throw new Error('The invitation entrance is unavailable.');
          return (await prepareSelectedConnectionEntry(owner, saved, draft.entryId!, active, draft.authKey,
            { read: () => local.readConnectionEntries(profile), write: async value => { assertCurrent(); await local.writeConnectionEntries(profile, value); } },
            webEntrySupported, signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000))).entryId;
        }) : undefined;
        setState(current => ({ ...current, profiles: [...current.profiles.filter(value => value.id !== profile.id), profile] }));
        await connectProfile(profile, { automatic, entryId: selectedEntryId, fromConnectionPage: true }, () => !signal?.aborted && generation === gatewayGenerationRef.current);
        if (activeProfileRef.current?.id !== profile.id || connectionStateRef.current !== 'connected') throw new Error('The approved device is saved. Resume its connection from Add Joko node.');
        await receiver.clear(draft.requestId);
      }
    };
  }, [connectProfile]);
  const multiDeviceSchedules = useMemo<MultiDeviceScheduleApi>(() => {
    const resolveGateway = (profileId: string): OrchestratorGateway => {
      const active = activeProfileRef.current;
      if (active !== undefined && active.id === profileId && connectionStateRef.current === "connected") {
        return taskGateway();
      }
      const profile = profilesRef.current.find((candidate) => candidate.id === profileId);
      if (profile === undefined || machineCacheRevoked(profile)) {
        throw new Error("The selected node is unavailable or access has been revoked.");
      }
      const binding = remoteMachineGatewaysRef.current.get(profileId);
      if (!binding?.connected || binding.gateway === undefined || binding.profileKey !== remoteMachineProfileKey(profile)) {
        throw new Error("The selected node is currently offline.");
      }
      return binding.gateway;
    };
    return {
      runSchedule: async (profileId, scheduleId, operationId) => resolveGateway(profileId).runSchedule(scheduleId, operationId),
      setScheduleEnabled: async (profileId, scheduleId, enabled) => resolveGateway(profileId).setScheduleEnabled(scheduleId, enabled),
      saveSchedule: async (profileId, scheduleId, draft) => resolveGateway(profileId).saveSchedule(scheduleId, draft),
      beginRemoteDeletion: (original, schedule) => {
        const { profile, binding, remoteGateway, liveEpoch, isCurrent } = requireRemoteMachineGateway(original.profile.id);
        if (remoteMachineProfileKey(profile) !== remoteMachineProfileKey(original.profile)
          || profile.deviceId !== original.profile.deviceId || liveEpoch !== original.epoch
          || !original.snapshot.schedules.includes(schedule) || binding.snapshot?.generation !== original.snapshot.generation) {
          throw new Error("The original schedule connection changed. Review it again.");
        }
        const current = () => isCurrent() ? binding.snapshot : undefined;
        const owner = JSON.stringify([profile.id, profile.serverId, liveEpoch]);
        return beginScheduleDeletionReview(schedule, {
          getSchedulerRuntime: remoteGateway.getSchedulerRuntime.bind(remoteGateway),
          deleteSchedule: async (id, disposition, validate) => {
            if (disposition !== "delete") return remoteGateway.deleteSchedule(id, disposition);
            const result = await binding.deletions?.remove({ kind: "schedule", id }, validate);
            if (!result || !current()) throw new Error("The original Schedule deletion has not been confirmed.");
            return result;
          }
        }, current, async sessions => {
          const preview = await summarizeWorktreeRemovalPreflights(owner, sessions.map(task => task.id),
            id => remoteGateway.getSessionWorktreeRemovalPreview(id));
          const latest = current();
          return latest && withActiveLeadWarnings(preview, sessions, latest.sessions);
        });
      },
      markScheduleRunRead: async (profileId, scheduleId, triggerId, intent) => resolveGateway(profileId).markScheduleRunRead(scheduleId, triggerId, intent),
      markScheduleRunsRead: async (profileId, scheduleId) => resolveGateway(profileId).markScheduleRunsRead(scheduleId),
      markAllScheduleRunsRead: async (profileId) => resolveGateway(profileId).markAllScheduleRunsRead(),
      acknowledgeSessionAttention: async (profileId, sessionId, cursor) => resolveGateway(profileId).acknowledgeSessionAttention(sessionId, cursor),
      acknowledgeSessionError: async (profileId, sessionId, cursor) => resolveGateway(profileId).acknowledgeSessionError(sessionId, cursor),
      deleteScheduleRun: async (profileId, scheduleId, triggerId) => resolveGateway(profileId).deleteScheduleRun(scheduleId, triggerId),
      restartScheduleRun: async (profileId, scheduleId, triggerId) => resolveGateway(profileId).restartScheduleRun(scheduleId, triggerId),
      listScheduleRunHistory: async (profileId, scheduleId, pageToken, pageSize) => resolveGateway(profileId).listScheduleRunHistory(scheduleId, pageToken, pageSize),
      getSchedulerRuntime: async (profileId, signal) => resolveGateway(profileId).getSchedulerRuntime(signal),
      promoteScheduleToProject: async (profileId, scheduleId) => resolveGateway(profileId).promoteScheduleToProject(scheduleId),
      cloneProjectScheduleToUser: async (profileId, scheduleId, displayName) => resolveGateway(profileId).cloneProjectScheduleToUser(scheduleId, displayName),
      removeProjectSchedule: async (profileId, scheduleId, keepPersonalCopy) => resolveGateway(profileId).removeProjectSchedule(scheduleId, keepPersonalCopy),
      listPendingProjectAutomations: async (profileId, signal) => resolveGateway(profileId).listPendingProjectAutomations(signal),
      reviewProjectAutomations: async (profileId, targetId, signal) => resolveGateway(profileId).reviewProjectAutomations(targetId, signal),
      reconcileProjectAutomations: async (profileId, targetId, decision) => resolveGateway(profileId).reconcileProjectAutomations(targetId, decision),
      probeTargetWorktree: async (profileId, targetId, signal) => resolveGateway(profileId).probeTargetWorktree(targetId, signal),
      listTargetWorktreeSources: async (profileId, targetId, signal) => resolveGateway(profileId).listTargetWorktreeSources(targetId, signal),
      refreshProfile: async (profileId) => {
        const active = activeProfileRef.current;
        if (active !== undefined && active.id === profileId && connectionStateRef.current === "connected") {
          await taskGateway().refresh();
          return;
        }
        const profile = profilesRef.current.find((candidate) => candidate.id === profileId);
        const binding = profile === undefined ? undefined : remoteMachineGatewaysRef.current.get(profileId);
        if (profile !== undefined && !machineCacheRevoked(profile) && binding?.connected && binding.gateway !== undefined && binding.profileKey === remoteMachineProfileKey(profile)) {
          await binding.gateway.refresh();
          return;
        }
        await refreshMachines();
      }
    };
  }, [machineCacheRevoked, refreshMachines, requireRemoteMachineGateway, taskGateway]);

  const transferChecks = useCallback((selection: PartnerTransferSelection, signal: AbortSignal) => {
    const check = () => {
      signal.throwIfAborted();
      const active = activeProfileRef.current;
      if (document.visibilityState === "hidden" || !active || partnerSourceKey(active) !== selection.targetKey
        || gatewayGenerationRef.current !== selection.connectionGeneration || connectionStateRef.current !== "connected"
        || String(snapshotRef.current.generation) !== selection.serviceGeneration
        || !profilesRef.current.some(item => item.serverId !== active.serverId && partnerSourceKey(item) === selection.sourceKey)) {
        throw new Error("The selected computers changed.");
      }
      validatePartnerSourceOwner(active, snapshotRef.current);
    };
    const verify = (result: import("./partner-sources.js").PartnerSourceResolution) => {
      check();
      if (result.partner.revision.toString() !== selection.revision || result.partner.displayName !== selection.name
        || result.partner.homeTargetId !== selection.homeTargetId || result.link.sessionId !== selection.sessionId) {
        throw new Error("The selected Partner changed. Refresh the directory.");
      }
    };
    check();
    return { check, verify };
  }, []);

  return useMemo<AppController>(() => ({
    deviceAuthorization,
    serverAccess: () => {
      const api = gateway().serverAccess?.();
      if (!api) throw new Error('Server access management is unavailable on this node.');
      return api;
    },
    deviceAuthorizationOwner: () => {
      const api = gateway().deviceAuthorizationOwner?.();
      if (!api) throw new Error('Device approval is unavailable on this node.');
      return api;
    },
    readDesktopMenuBarUsage: async (source, signal, refreshAccounts) => {
      const expectedKey = remoteMachineProfileKey(source.profile);
      const primary = source.epoch === undefined;
      const generation = gatewayGenerationRef.current;
      const binding = primary ? undefined : remoteMachineGatewaysRef.current.get(source.profile.id);
      const original = primary ? gatewayRef.current : binding?.gateway;
      const current = (): boolean => {
        signal.throwIfAborted();
        const saved = profilesRef.current.find(profile => profile.id === source.profile.id);
        if (!original || !saved || remoteMachineProfileKey(saved) !== expectedKey) return false;
        if (primary) return gatewayRef.current === original && gatewayGenerationRef.current === generation
          && source.connectionGeneration === generation && connectionStateRef.current === "connected"
          && activeProfileRef.current !== undefined && remoteMachineProfileKey(activeProfileRef.current) === expectedKey
          && snapshotRef.current.generation === source.snapshot.generation;
        const live = remoteMachineGatewaysRef.current.get(source.profile.id);
        return live !== undefined && live === binding && live.gateway === original && live.connected && live.profileKey === expectedKey
          && live.liveEpoch === source.epoch && live.snapshot?.generation === source.snapshot.generation;
      };
      if (!current() || !original) throw new Error("The menu bar usage connection is no longer current.");
      return readDesktopMenuBarUsage(original, signal, current, source.snapshot.providers, refreshAccounts === true, !primary);
    },
    state,
    nativeTaskStatusCompletionSource: (route) => {
      const profile = profilesRef.current.find(value => value.id === route.profileId && value.serverId === route.serverId);
      if (!profile || route.profileKey !== nativeTaskStatusProfileKey(profile)) return undefined;
      const expectedKey = remoteMachineProfileKey(profile), generation = gatewayGenerationRef.current;
      const binding = route.epoch === undefined ? undefined : remoteMachineGatewaysRef.current.get(route.profileId);
      const original = route.epoch === undefined ? gatewayRef.current : binding?.gateway;
      const partner = route.partnerId === undefined ? undefined : binding?.partners?.find(value => value.id === route.partnerId
        && value.canonicalSessionId === route.sessionId && (value.lifecycle === "active" || value.lifecycle === "paused"));
      if (route.partnerId !== undefined && partner === undefined) return undefined;
      const readSnapshot = (): AppSnapshot | undefined => {
        const saved = profilesRef.current.find(value => value.id === route.profileId);
        if (!original || !saved || remoteMachineProfileKey(saved) !== expectedKey) return undefined;
        if (route.profileKey !== nativeTaskStatusProfileKey(saved)) return undefined;
        if (route.epoch === undefined) return gatewayRef.current === original && gatewayGenerationRef.current === generation
          && route.connectionGeneration === generation
          && connectionStateRef.current === "connected" && activeProfileRef.current
          && remoteMachineProfileKey(activeProfileRef.current) === expectedKey ? snapshotRef.current : undefined;
        const live = remoteMachineGatewaysRef.current.get(route.profileId);
        return live === binding && live?.gateway === original && live.connected && live.profileKey === expectedKey
          && live.liveEpoch === route.epoch ? live.snapshot : undefined;
      };
      const snapshot = readSnapshot();
      const session = snapshot?.sessions.find(value => value.id === route.sessionId && value.generation === route.generation);
      if (!session || !original || snapshot?.generation !== route.sourceGeneration || session.hidden || session.archived
        || session.state === "running" || session.state === "waiting" || session.state === "retrying" || session.activeRunId !== undefined) return undefined;
      const attention = session.attention;
      const current = (): boolean => {
        const now = readSnapshot();
        const value = now?.sessions.find(candidate => candidate.id === session.id);
        const currentPartner = partner === undefined ? undefined : binding?.partners?.find(candidate => candidate.id === partner.id);
        return now?.generation === route.sourceGeneration && value?.generation === session.generation
          && !value.archived && !value.hidden && value.activeRunId === undefined && value.state === session.state
          && value.attention?.attentionCursor.opaqueToken === attention?.attentionCursor.opaqueToken
          && value.taskActivity?.runId === session.taskActivity?.runId
          && (partner === undefined || currentPartner?.canonicalSessionId === session.id
            && currentPartner.activity.latestReplyCursor === partner.activity.latestReplyCursor
            && currentPartner.lifecycle === partner.lifecycle);
      };
      const assertCurrent = () => { if (!current()) throw new Error("The native completion owner changed."); };
      return { session, canArchive: partner === undefined, isCurrent: current,
        readArchivePreview: async (signal) => { assertCurrent(); const value = await original.getSessionWorktreeRemovalPreview(session.id, signal); assertCurrent(); return value; },
        archive: async (confirmation) => { assertCurrent(); if (partner !== undefined) throw new Error("A Partner conversation cannot be archived here."); await original.archiveSession(session.id, true, confirmation); },
        markRead: async () => {
          assertCurrent();
          if (partner !== undefined) {
            if (partner.activity.latestReplyCursor === undefined) throw new Error("The Partner completion has no current read cursor.");
            await original.recordViewedPartnerReply({ partnerId: partner.id, canonicalSessionId: session.id,
              expectedRuntimeGeneration: session.generation.toString(), throughCursor: partner.activity.latestReplyCursor.toString() });
            return;
          }
          if (!attention) throw new Error("The completion has no current read receipt.");
          if (attention.kind === "error") await original.acknowledgeSessionError(session.id, attention.attentionCursor);
          else await original.acknowledgeSessionAttention(session.id, attention.attentionCursor);
        } };
    },
    ...ownerServices,
    ...(artifactGateway === undefined || state.connectionState !== "connected" ? {} : { taskSharing: artifactGateway.taskSharingApi() }),
    startRendererSettings,
    appDefaultModelUi: {
      watchAppDefaultModel: (id, signal, documentId) => gateway().watchAppDefaultModel(id, signal, documentId),
      syncAppDefaultModel: (id, mirror, signal) => gateway().syncAppDefaultModel(id, mirror, signal),
      claimAppDefaultModel: (id, requestId, signal) => gateway().claimAppDefaultModel(id, requestId, signal),
      getAppDefaultModel: (signal) => gateway().getAppDefaultModel(signal),
      requestAppDefaultModel: (input, signal) => gateway().requestAppDefaultModel(input, signal)
    },
    probeRuntimeActivity,
    connect: (profile, options) => connect(profile, { ...options, fromConnectionPage: true }),
    refreshConnectionEntries,
    connectSavedInvitation,
    prepareConnectionEntry,
    selectConnectionEntry,
    setConnectionEntryPolicy,
    pair,
    authorizeNewDevice: async options => {
      const active = gateway();
      if (!active.authorizeNewDevice) throw new Error("New-device authorization is unavailable.");
      if (options?.irohRelay === undefined) return active.authorizeNewDevice(options);
      const profile = activeProfileRef.current;
      if (profile === undefined || profile.endpointPublicKey === undefined) throw new Error('The original pinned node connection is required.');
      const { requireIrohRelayInvitationRequest, trustedEndpointTransport } = await import('@joko/connection-transport/trust');
      const transport = trustedEndpointTransport(profile.origin, profile.endpointPublicKey, profile.transportKind ?? 'https');
      const request = requireIrohRelayInvitationRequest(transport, options);
      if (transport?.kind !== 'iroh' || request === undefined) throw new Error('Select the original iroh node entrance.');
      const local = requireLocal(localRef.current), input = { ...request, requestId: randomUuid(), nodeEndpointId: transport.endpointId };
      const retained = await local.claimIrohRelayRequest(profile, input);
      if (gateway() !== active || activeProfileRef.current !== profile) throw new Error('The original node connection changed.');
      return active.authorizeNewDevice({ irohRelay: retained, onIrohRelayLease: expiresAt => local.confirmIrohRelayRequest(profile, retained, expiresAt) });
    },
    cancelDevicePairing: invitation => {
      const active = gateway();
      if (!active.cancelDevicePairing) throw new Error("Pairing cancellation is unavailable.");
      return active.cancelDevicePairing(invitation);
    },
    trustEndpoint: async (origin, endpointPublicKey, replace, serverId, endpointTransport) => {
      const input = { origin: normalizeOrchestratorOrigin(origin), endpointPublicKey, serverId, endpointTransport, transportKind: endpointTransport?.kind ?? 'https' as const };
      if (replace === true) replaceEndpointTrust(input); else rememberEndpointTrust(input);
      if (endpointTransport !== undefined) for (const profile of profilesRef.current) {
        if (profile.origin === input.origin && profile.endpointPublicKey === endpointPublicKey && profile.transportKind === endpointTransport.kind) await requireLocal(localRef.current).saveEndpointTransport(profile);
      }
    },
    createTailcatClient: (origin, endpointPublicKey, endpointTransport) => createTailcatClientIdentity(normalizeOrchestratorOrigin(origin), endpointPublicKey, endpointTransport),
    createIrohClient: (origin, endpointPublicKey, endpointTransport, mobileMode) => createIrohClientIdentity(origin === undefined ? undefined : normalizeOrchestratorOrigin(origin), endpointPublicKey, endpointTransport, mobileMode),
    disconnect,
    forgetProfile,
    logoutProfile,
    refreshDiscoveredNodes,
    refreshMachines,
    setMachineSelection,
    switchMachine,
    isMachineRouteHandoffPending: () => machineRouteHandoffRef.current?.isCurrent() === true,
    openMachineCatalog,
    openMachineSchedules,
    multiDeviceSchedules,
    openMachineSession,
    readRemoteMessageLabel: async (profileId, epoch, target) => {
      if (paneRef.current || state.sessionAccess || state.taskSource?.kind === "joined" || !state.ready) return null;
      const { remoteGateway, liveEpoch, isCurrent } = requireRemoteMachineGateway(profileId, target.sessionId);
      if (epoch !== liveEpoch) return null;
      const label = await readReferencedMessage(remoteGateway, target, "label");
      return isCurrent() ? label : null;
    },
    openConversationLink: async (value, newWindow, signal) => {
      const unavailable = () => new Error(translate(resolveLocalePreference(preferencesRef.current.locale, systemLocale), "timeline.referenceUnavailable"));
      const target = parseConversationLink(value);
      if (!target || state.sessionAccess || state.taskSource?.kind === "joined" || !state.ready) throw unavailable();
      signal?.throwIfAborted();
      const serverId = target.kind === "session" ? target.serverId : target.link.serverId;
      const explicit = target.kind === "session" ? target.profileId : undefined;
      const embedded = paneRef.current;
      if (embedded) {
        const owner = embedded.binding.profile;
        if (!embedded.binding.isCurrent() || !embedded.openConversationLink
          || serverId !== undefined && serverId !== owner.serverId || explicit !== undefined && explicit !== owner.id) throw unavailable();
        // An unqualified task belongs to the pane that displayed the link.
        const address = new URL(value);
        if (target.kind === "session") {
          address.searchParams.set("profile", owner.id);
          address.searchParams.set("server", owner.serverId);
        }
        return embedded.openConversationLink(address.href, newWindow, signal);
      }
      const active = activeProfileRef.current, profiles = profilesRef.current;
      const id = taskLinkSourceProfileId(profiles.map(profile => ({ profileId: profile.id, serverId: profile.serverId })),
        active?.id, explicit, serverId);
      const profile = profiles.find(row => row.id === id);
      if (!profile || machineCacheRevoked(profile)) throw unavailable();
      const fixed = !!partnerWindowOwnerRef.current || isSessionApplicationWindow(window.location);
      const key = remoteMachineProfileKey(profile);
      const switchSource = !active || remoteMachineProfileKey(active) !== key || connectionStateRef.current !== "connected";
      const timeout = AbortSignal.timeout(30_000);
      const scope = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const available = () => !scope.aborted && !machineCacheRevoked(profile)
        && profilesRef.current.some(row => remoteMachineProfileKey(row) === key);
      if (target.kind === "session") {
        const { sessionId, messageId, messageEventId } = target;
        if (!fixed && !newWindow) {
          return openMachineSession(profile.id, sessionId, { serverId: profile.serverId, messageId, messageEventId, isCurrent: available });
        }
        const generation = gatewayGenerationRef.current, revision = navigationRevisionRef.current;
        if (fixed && active?.id !== profile.id) throw unavailable();
        const snapshot = await loadMachineSnapshot(profile, true);
        if (!available() || generation !== gatewayGenerationRef.current || revision !== navigationRevisionRef.current
          || !snapshot.sessions.some(row => row.id === sessionId)) throw unavailable();
        const desktop = window.jokoDesktop;
        const anchor = messageId === undefined ? undefined : { messageId, ...(messageEventId === undefined ? {} : { messageEventId }) };
        if (desktop?.capabilities.includes("session.windows")) {
          await desktop.sessionWindows.open({ sessionId, profileId: profile.id, ...anchor });
        } else if (!desktop) {
          openSessionWindowFallback(window.location, sessionId, profile.id, anchor);
        } else throw unavailable();
        return;
      }
      const link = target.link;
      const verify = async (gateway: OrchestratorGateway, snapshot: AppSnapshot) => {
        if (!available()) throw unavailable();
        validatePartnerSourceOwner(profile, snapshot);
        if (!await readNetworkMessageLink(gateway.partnerNetworkApi(), profile.serverId, link, scope) || !available()) throw unavailable();
      };
      if (fixed || newWindow) {
        const desktop = window.jokoDesktop, generation = gatewayGenerationRef.current;
        if (fixed && active?.id !== id || !desktop?.capabilities.includes("session.windows") || !desktop.sessionWindows?.openPartner) throw unavailable();
        await loadMachineSnapshot(profile, true, verify);
        if (!available() || generation !== gatewayGenerationRef.current || desktop !== window.jokoDesktop) throw unavailable();
        await desktop.sessionWindows.openPartner({ kind: "group", profileId: profile.id, serverId: profile.serverId,
          conversationId: link.groupId, messageLink: value });
        return;
      }
      const handoff = beginMachineRouteHandoff(switchSource);
      const original = () => handoff.isCurrent() && available();
      try {
        if (switchSource) {
          // A bad public address must not replace the user's connection.
          await loadMachineSnapshot(profile, true, verify);
          if (!original() || !await connectProfile(profile, undefined, original)) throw unavailable();
        }
        const gateway = gatewayRef.current, generation = gatewayGenerationRef.current;
        const current = () => original() && gateway === gatewayRef.current && generation === gatewayGenerationRef.current
          && connectionStateRef.current === "connected" && activeProfileRef.current !== undefined
          && remoteMachineProfileKey(activeProfileRef.current) === key;
        if (!gateway || !current()) throw unavailable();
        await verify(gateway, snapshotRef.current);
        if (!current()) throw unavailable();
        validatePartnerSourceOwner(profile, snapshotRef.current);
        const destination = networkLinkRoute(profile, generation, link);
        await new Promise<void>(resolve => handoff.open(destination, current, resolve));
        const committed = routeRef.current;
        if (committed.kind !== "partners" || committed.groupMessage !== destination.groupMessage) throw unavailable();
      } finally { handoff.release(); }
    },
    openSourcePartnerTask,
    readSourcePartnerTasks: (sourceKey, partnerId, revision, signal, assistant) =>
      partnerDirectoryRef.current!.readTasks(sourceKey, partnerId, revision, signal, assistant),
    readRemoteSession,
    renameRemoteSession,
    markRemoteSessionUnread: async (profileId, session) => {
      const { remoteGateway } = requireRemoteMachineGateway(profileId, session.id);
      if (!remoteGateway.markSessionUnread) throw new Error("The original node cannot mark this task unread.");
      await remoteGateway.markSessionUnread(session);
    },
    pinRemoteSession,
    beginRemoteSessionRemoval,
    applyRemoteInboxChoice,
    remoteInboxOperation,
    taskCopy,
    pairedSsh,
    setupMigration,
    setupSshHost: setupSshSelection !== undefined && state.connectionState === "connected" && state.activeProfile !== undefined
      && setupSshSelection.owner === remoteMachineProfileKey(state.activeProfile) && setupSshSelection.generation === linkGatewayGeneration
      ? setupSshSelection.selection : undefined,
    finishSetupSshHost,
    memoryTidy,
    withPartnerRosterRead: (source, epoch, signal, read) => partnerDirectoryRef.current!.withRosterRead(source, epoch, signal, read),
    bindRemotePartner: async (source, partnerId, signal) => {
      const expected = profilesRef.current.find(profile => partnerSourceKey(profile) === source);
      if (!expected || expected.id === activeProfileRef.current?.id) throw new Error("The selected remote Partner source changed.");
      const { profile, binding, remoteGateway, liveEpoch, isCurrent } = requireRemoteMachineGateway(expected.id);
      const local = requireLocal(localRef.current);
      const assertOwner = () => {
        signal.throwIfAborted();
        if (!isCurrent() || !binding.snapshot || partnerSourceKey(profile) !== source) throw new Error("The remote Partner connection changed.");
        validatePartnerSourceOwner(profile, binding.snapshot);
      };
      assertOwner();
      // The subscribed stream already owns the live session projection.
      // Re-read the canonical link on that stream without restarting a full
      // machine scan twice for the same drop.
      const [profileRow, links] = await Promise.all([
        remoteGateway.getPartner(partnerId, signal), remoteGateway.listPartnerSessions(partnerId, signal)
      ]);
      assertOwner();
      const resolved = validatePartnerSourceSession(partnerId, profileRow, links, binding.snapshot!);
      const generation = binding.snapshot!.generation;
      const { partner, link, session } = resolved;
      return { profile, local, gateway: remoteGateway, epoch: liveEpoch, partnerId, revision: partner.revision, sessionId: session.id, sessionGeneration: session.generation,
        isCurrent: () => {
          try {
            assertOwner();
            const snapshot = binding.snapshot!;
            return snapshot.generation === generation
              && validatePartnerSourceSession(partnerId, partner, [link], snapshot).session.generation === session.generation;
          } catch { return false; }
        } };
    },
    openSourcePartner,
    assertPartnerTransfer: (selection, signal) => { transferChecks(selection, signal); },
    readPartnerTransfer: async (selection, signal) => {
      const { verify } = transferChecks(selection, signal);
      const result = await partnerDirectoryRef.current!.resolve(selection.sourceKey, selection.partnerId, signal);
      verify(result);
      return result.partner;
    },
    readPartnerTransferSkills: async (selection, signal) => {
      const { check, verify } = transferChecks(selection, signal);
      const skills = await partnerDirectoryRef.current!.readSkills(selection.sourceKey, selection.partnerId, signal, verify);
      check();
      return skills;
    },
    readPartnerTransferContext: async (selection, signal) => {
      const { check, verify } = transferChecks(selection, signal);
      const result = await partnerDirectoryRef.current!.readContext(selection.sourceKey, selection.partnerId, signal, verify);
      check();
      return result;
    },
    readPartnerTransferCapabilities: async (selection, signal) => {
      const { check, verify } = transferChecks(selection, signal);
      const result = await partnerDirectoryRef.current!.readCapabilities(selection.sourceKey, selection.partnerId, signal, verify);
      check();
      return result;
    },
    pinSourcePartner: (key, epoch, partner) => partnerDirectoryRef.current!.pin(key, epoch, partner),
    refreshPartnerSource: (sourceKey) => partnerDirectoryRef.current!.refresh(sourceKey),
    readSourcePartnerAvatar: (sourceKey, partnerId, revision, image, signal) => partnerDirectoryRef.current!.readAvatar(sourceKey, partnerId, revision, image, signal),
    retryManagedOrchestrator,
    cancelAutomaticConnectionAttempt,
    setAutomaticConnectionEnabled,
    navigate,
    setLocale,
    setTheme,
    runPluginAppearance,
    setUiFamily,
    setChatLayout: (chatLayout, chatWidthPercent) => updatePreferences({ chatLayout, chatWidthPercent }),
    setCodeFamily,
    setTerminalFamily,
    setUiSize,
    setCodeSize,
    setTerminalSize,
    changeWindowZoom,
    setComposerSendShortcut,
    setComposerFollowUpBehavior: (composerFollowUpBehavior) => updatePreferences({ composerFollowUpBehavior }),
    setMessageSearchSort: (messageSearchSort) => updatePreferences({ messageSearchSort }),
    setMessageNavRailEnabled: (messageNavRailEnabled) => updatePreferences({ messageNavRailEnabled }),
    setWorktreeModelNaming: worktreeModelNaming => updatePreferences({ worktreeModelNaming }),
    setShowIgnoredDirectories: showIgnoredDirectories => updatePreferences({ showIgnoredDirectories }),
    setHomeUsageDashboard: enabled => {
      const profile = state.activeProfile;
      return mutatePreferences(current => {
        if (!profile || profile.id !== activeProfileRef.current?.id || profile.serverId !== activeProfileRef.current.serverId) {
          throw new Error("The current application connection changed.");
        }
        return { ...current, homeUsageDashboardByOwner: withHomeUsageDashboard(current.homeUsageDashboardByOwner, profile.serverId, enabled) };
      });
    },
    resetMessageNavRailEnabled: () => updatePreferences({ messageNavRailEnabled: true }),
    getPersonalizationPrompt: () => personalizationPromptForOwner(
      preferencesRef.current.personalizationPrompts,
      state.activeProfile?.serverId
    ),
    setPersonalizationPrompt: (value) => {
      const ownerId = state.activeProfile?.serverId;
      if (ownerId === undefined) return Promise.reject(new Error("Connect to a Joko node before changing personalization instructions."));
      return mutatePreferences((current) => ({
        ...current,
        personalizationPrompts: withPersonalizationPrompt(current.personalizationPrompts, ownerId, value)
      }));
    },
    resetPersonalizationPrompt: () => {
      const ownerId = state.activeProfile?.serverId;
      if (ownerId === undefined) return Promise.reject(new Error("Connect to a Joko node before changing personalization instructions."));
      return mutatePreferences((current) => ({
        ...current,
        personalizationPrompts: withPersonalizationPrompt(current.personalizationPrompts, ownerId, "")
      }));
    },
    setLinkOpenPreference: (kind, preference) => updatePreferences(kind === "web"
      ? { webLinkOpenPreference: preference } : { localLinkOpenPreference: preference }),
    resetLinkOpenPreference: (kind) => updatePreferences(kind === "web"
      ? { webLinkOpenPreference: LINK_OPEN_DEFAULTS.web } : { localLinkOpenPreference: LINK_OPEN_DEFAULTS.local }),
    setStreamFadeEnabled: (streamFadeEnabled) => updatePreferences({ streamFadeEnabled }),
    setPartnerReplyQuotesVisible: showPartnerReplyQuotes => updatePreferences({ showPartnerReplyQuotes }),
    resetStreamFadeEnabled: () => updatePreferences({ streamFadeEnabled: true }),
    setSessionNotificationsEnabled,
    setWorktreePreference: (key, mode) => mutatePreferences(current => withWorktreePreference(current, key, mode)),
    setProjectWorktreeProfile: (projectKey, profile) => mutatePreferences(current => ({
      ...current, worktreeProfilesByProject: withProjectWorktreeProfile(current.worktreeProfilesByProject, projectKey, profile)
    })),
    setProjectWorktreeEnabled: (projectKey, enabled) => mutatePreferences(current =>
      withWorktreePreference(current, projectKey, enabled ? "immediate" : "main")),
    snoozeWorktreeClutter: (targetKey, untilMs = Date.now() + WORKTREE_CLUTTER_SNOOZE_MS) => mutatePreferences((current) => ({
      ...current,
      worktreeClutterSnoozedUntilByTarget: withWorktreeClutterSnoozedUntil(current.worktreeClutterSnoozedUntilByTarget, targetKey, untilMs)
    })),
    openHttpLink,
    openWorkspaceHtml,
    setSidebarDisplayPreferences: (patch) => enqueuePreferenceOperation(async () => {
      // Hiding the last visible project is also the user's save receipt.
      // Publish it only after the IndexedDB transaction survives a reload.
      const owner = requireLocal(localRef.current);
      const saved = await owner.mutatePreferences(current => ({
        ...current,
        sidebarDisplayPreferences: withSidebarDisplayPreferences(current.sidebarDisplayPreferences, patch)
      }));
      if (localRef.current !== owner) return;
      const next = { ...preferencesRef.current, sidebarDisplayPreferences: saved.sidebarDisplayPreferences };
      preferencesRef.current = next;
      setState(current => withControllerPreferences(current, next, systemLocale));
    }),
    setSidebarOwnerLayout: (patch) => {
      const ownerId = state.activeProfile?.serverId;
      if (ownerId === undefined) return Promise.reject(new Error("Connect to a Joko node before changing sidebar layout."));
      return mutatePreferences((current) => ({
        ...current,
        sidebarOwnerLayouts: withSidebarOwnerLayout(current.sidebarOwnerLayouts, ownerId, patch)
      }));
    },
    setAppShortcutOverride: (id, value) => mutatePreferences((current) => ({
      ...current,
      appShortcutOverrides: withAppShortcutOverride(current.appShortcutOverrides, id, value)
    }), true),
    resetAppShortcutOverrides: () => updatePreferences({ appShortcutOverrides: {} }),
    setInspectorOpen: (inspectorOpen) => updatePreferences({ inspectorOpen }),
    setNavigationOpen: (navigationOpen) => {
      const navigationMode = navigationOpen ? "expanded" : "hidden";
      return updatePreferences({ navigationOpen, navigationMode });
    },
    setNavigationLayout: ({ mode, width }) => updatePreferences({
      navigationOpen: mode !== "hidden",
      navigationMode: mode,
      navigationWidth: normalizeNavigationWidth(width)
    }),
    synchronizeLayoutReset: () => {
      const ownerId = state.activeProfile?.serverId;
      void resetClientLayout(ownerId, layoutResetPersistsSessionSplit(window.location.search)).catch(() => undefined);
      const next = {
        ...preferencesRef.current,
        inspectorOpen: DEFAULT_UI_PREFERENCES.inspectorOpen,
        navigationOpen: DEFAULT_UI_PREFERENCES.navigationOpen,
        navigationMode: DEFAULT_UI_PREFERENCES.navigationMode,
        navigationWidth: DEFAULT_UI_PREFERENCES.navigationWidth
      };
      preferencesRef.current = next;
      setState((current) => withControllerPreferences(current, next, systemLocale));
    },
    resetLayoutPreferences: async () => {
      const ownerId = state.activeProfile?.serverId;
      const [inspectorReset] = await Promise.all([
        resetClientLayout(ownerId, layoutResetPersistsSessionSplit(window.location.search)),
        updatePreferences({
          inspectorOpen: DEFAULT_UI_PREFERENCES.inspectorOpen,
          navigationOpen: DEFAULT_UI_PREFERENCES.navigationOpen,
          navigationMode: DEFAULT_UI_PREFERENCES.navigationMode,
          navigationWidth: DEFAULT_UI_PREFERENCES.navigationWidth
        })
      ]);
      if (window.jokoDesktop?.capabilities.includes("layout.reset") !== true) {
        publishClientLayoutResetOccurrence();
      }
      return inspectorReset ? undefined : "inspector-retained";
    },
    dismissExtensionNotification: (eventId) => setState((current) => ({
      ...current,
      extensionNotifications: current.extensionNotifications.filter((notification) => notification.eventId !== eventId)
    })),
    readDraft,
    saveDraft,
    openPairedDraft,
    openNewComposerDraft,
    projectCreation: projectCreationAvailable ? openProjectCreation : undefined,
    externalSessionImport: externalHistoryAvailable ? openExternalSessionImport : undefined,
    readDraftSnapshot,
    saveDraftIfRevision,
    readPendingMessageFork,
    forkMessage,
    messageEditDrafts,
    historyRewindReceipts,
    readPendingSideChat,
    savePendingSideChat,
    adoptPendingSideChat,
    restoreFirstInputDraft,
    ...newTaskDraftApi,
    ...inputApi,
    refreshProviderAccountUsage: (backendId, providerId, signal) => gateway().refreshProviderAccountUsage(backendId, providerId, signal),
    readProviderAccountBalance: (backendId, providerId, forceRefresh, signal) => gateway().readProviderAccountBalance(backendId, providerId, forceRefresh, signal),
    providerAccountResets: () => gateway().providerAccountResets?.(),
    pluginEngineAccounts: () => gateway().pluginEngineAccounts?.(),
    getSessionContextBudget: (sessionId, generation, signal, options) => gateway().getSessionContextBudget(sessionId, generation, signal, options),
    setSessionContextBudget: (observed, tokens, signal) => gateway().setSessionContextBudget(observed, tokens, signal),
    readTaskProviderGroupUsage,
    readHistoryForkSource: (location, signal) => gateway().readHistoryForkSource?.(location, signal) ?? Promise.resolve(undefined),
    readRuntimeHandoff: (sessionId, generation, eventId, signal) =>
      gateway().readRuntimeHandoff?.(sessionId, generation, eventId, signal) ?? Promise.resolve(undefined),
    readTaskProviderGroupRebalance: (sessionId, generation, signal) => gateway().readTaskProviderGroupRebalance?.(sessionId, generation, signal) ?? Promise.resolve(undefined),
    getArtifactStorageStats: (protectedSha256) => gateway().getArtifactStorageStats(protectedSha256),
    scanArtifactStorage: (protectedSha256) => gateway().scanArtifactStorage(protectedSha256),
    reconcileArtifactStorage: (protectedSha256) => gateway().reconcileArtifactStorage(protectedSha256),
    beginArtifactStorageCleanup: (scanToken, protectedSha256) => gateway().beginArtifactStorageCleanup(scanToken, protectedSha256),
    getArtifactStorageCleanup: (maintenanceId) => gateway().getArtifactStorageCleanup(maintenanceId),
    getTaskHistoryMaintenanceSupport: () => gateway().getTaskHistoryMaintenanceSupport(),
    scanTaskHistory: (retention, includeActiveTasks) => gateway().scanTaskHistory(retention, includeActiveTasks),
    beginTaskHistoryCleanup: (scanId, backupEnabled) => gateway().beginTaskHistoryCleanup(scanId, backupEnabled),
    getTaskHistoryCleanup: (maintenanceId) => gateway().getTaskHistoryCleanup(maintenanceId),
    cancelTaskHistoryCleanup: (maintenanceId) => gateway().cancelTaskHistoryCleanup(maintenanceId),
    ...voiceApi,
    ...terminalApi,
    testVoiceInputConnection: (signal) => gateway().testVoiceInputConnection(signal),
    startReview: (sourceSessionId, focus, attachments) => gateway().startReview(sourceSessionId, focus, attachments),
    reobserveReview: (reviewRunId) => gateway().reobserveReview(reviewRunId),
    abort: (...args) => gateway().abort(...args),
    abortRetry: (runId) => gateway().abortRetry(runId),
    retry: (...args) => gateway().retry(...args),
    resetSession: (sessionId) => gateway().resetSession(sessionId),
    deleteSessionMessage: async (...args) => taskGateway().deleteSessionMessage(...args),
    renameSession: async (sessionId, name) => taskGateway().renameSession(sessionId, name),
    createTaskTag: (originSessionId, name, color, expectedCatalogRevision, presetId) =>
      gateway().createTaskTag(originSessionId, name, color, expectedCatalogRevision, presetId),
    updateTaskTag: (originSessionId, tagId, expectedRevision, patch) =>
      gateway().updateTaskTag(originSessionId, tagId, expectedRevision, patch),
    reorderTaskTags: (originSessionId, taskTagIds, expectedCatalogRevision) =>
      gateway().reorderTaskTags(originSessionId, taskTagIds, expectedCatalogRevision),
    setSessionTaskTags: (originSessionId, sessionIds, taskTagIds, attached) =>
      gateway().setSessionTaskTags(originSessionId, sessionIds, taskTagIds, attached),
    previewTaskTagDeletion: (taskTagId, signal) => gateway().previewTaskTagDeletion(taskTagId, signal),
    deleteTaskTag: (originSessionId, preview) => gateway().deleteTaskTag(originSessionId, preview),
    suggestSessionTitle: async (sessionId, signal) => {
      const result = await taskGateway().suggestSessionTitle(sessionId, signal);
      taskGateway();
      return result;
    },
    markSessionUnread: async (session) => {
      const original = gateway();
      if (!original.markSessionUnread) throw new Error("The connected node cannot mark this task unread.");
      await original.markSessionUnread(session);
    },
    pinSession: (sessionId, pinned) => gateway().pinSession(sessionId, pinned),
    offlineInboxOperation: (profile, id, intent, signal) => gateway().offlineInboxOperation!(profile, id, intent, signal),
    completeRetainedInboxTask: (id, generation, observedAt, expected) => gateway().completeRetainedInboxTask(id, generation, observedAt, expected),
    setSessionSnooze: (sessionId, choice) => gateway().setSessionSnooze(sessionId, choice),
    archiveSession: (sessionId, archived, confirmation, batch) => gateway().archiveSession(sessionId, archived, confirmation, batch),
    openSideChat: (...args) => gateway().openSideChat(...args),
    readSideChatOperation: (...args) => gateway().readSideChatOperation!(...args),
    getSessionWorktreeRemovalPreview: async (sessionId, signal) => taskGateway().getSessionWorktreeRemovalPreview(sessionId, signal),
    moveSessionProject: (sessionId, projectId, catalogImport) => gateway().moveSessionProject(sessionId, projectId, catalogImport),
    acknowledgeSessionAttention: async (sessionId, throughCursor) => taskGateway().acknowledgeSessionAttention(sessionId, throughCursor),
    viewedTaskAttentionOperation: (...args) => taskGateway().viewedTaskAttentionOperation!(...args),
    acknowledgeSessionError: async (sessionId, throughCursor) => taskGateway().acknowledgeSessionError(sessionId, throughCursor),
    ...taskDeletion,
    askHelp: (messages, locale, signal) => gateway().askHelp(messages, locale, signal),
    createHelpFeedbackDraft: (draft, signal) => gateway().createHelpFeedbackDraft(draft, signal),
    listWorktreeRecycleStatus: (signal) => gateway().listWorktreeRecycleStatus(signal),
    getPersonalDevelopment: (signal) => gateway().getPersonalDevelopment(signal),
    startPersonalDevelopmentDoctor: (...args: Parameters<OperationApi["startPersonalDevelopmentDoctor"]>) => gateway().startPersonalDevelopmentDoctor(...args),
    controlPersonalDevelopmentDoctor: (...args: Parameters<OperationApi["controlPersonalDevelopmentDoctor"]>) => gateway().controlPersonalDevelopmentDoctor(...args),
    watchPersonalDevelopment: (generation, onUpdate, signal) => gateway().watchPersonalDevelopment(generation, onUpdate, signal),
    runPersonalDevelopmentAction: (action, operationId, signal) => gateway().runPersonalDevelopmentAction(action, operationId, signal),
    startPersonalDevelopmentTask: (draft, operationId, signal) => gateway().startPersonalDevelopmentTask(draft, operationId, signal),
    controlPersonalDevelopmentTask: (taskId, action, message, operationId, signal) => gateway().controlPersonalDevelopmentTask(taskId, action, message, operationId, signal),
    controlWorktreeRecycle: (record, action, signal) => gateway().controlWorktreeRecycle(record, action, signal),
    getWorktreeAutoCleanupPolicy: (signal) => gateway().getWorktreeAutoCleanupPolicy(signal),
    setWorktreeAutoCleanupPolicy: (patch, signal) => gateway().setWorktreeAutoCleanupPolicy(patch, signal),
    listWorktreeCleanupOverview: (targetIds, signal) => gateway().listWorktreeCleanupOverview(targetIds, signal),
    cleanupIdleWorktrees: (input, signal) => gateway().cleanupIdleWorktrees(input, signal),
    getTargetWorktreeWorkspaceSummary: (targetId, signal) => gateway().getTargetWorktreeWorkspaceSummary(targetId, signal),
    resolveTargetLinkedWorktree: (targetId, worktreeKey, signal) => gateway().resolveTargetLinkedWorktree(targetId, worktreeKey, signal),
    projectCheckout: targetId => gateway().projectCheckout(targetId),
    suggestWorktreeName: async (targetId, revision, text, signal) => preferencesRef.current.worktreeModelNaming
      ? gateway().suggestWorktreeName?.(targetId, revision, text, signal) : undefined,
    watchTargetWorktreePreferences: (targetId, initial, checkoutDefault, signal) =>
      gateway().watchTargetWorktreePreferences(targetId, initial, checkoutDefault, signal),
    setNewTaskCheckoutDefault: (targetId, previous, mode, signal) =>
      gateway().setNewTaskCheckoutDefault(targetId, previous, mode, signal),
    setTargetWorktreeSourcePreference: (targetId, expectedRevision, sourceRef, signal) =>
      gateway().setTargetWorktreeSourcePreference(targetId, expectedRevision, sourceRef, signal),
    probeTargetWorktree: (targetId, signal) => gateway().probeTargetWorktree(targetId, signal),
    listTargetWorktreeSources: (targetId, signal) => gateway().listTargetWorktreeSources(targetId, signal),
    getTargetWorktreeBranchStatus: (targetId, sourceRef, signal) => gateway().getTargetWorktreeBranchStatus(targetId, sourceRef, signal),
    syncTargetWorktreeBranch: (input, signal) => gateway().syncTargetWorktreeBranch(input, signal),
    getWorktreeBranchSyncOperation: (operationId, signal) => gateway().getWorktreeBranchSyncOperation(operationId, signal),
    discoverNativeSessions: (targetId, signal) => gateway().discoverNativeSessions(targetId, signal),
    scanNativeSessionCatalog: (backendId, options) => gateway().scanNativeSessionCatalog(backendId, options),
    listNativeCatalogAdoptions: (signal) => gateway().listNativeCatalogAdoptions(signal),
    reconcileNativeCatalogAdoption: (operationId) => gateway().reconcileNativeCatalogAdoption(operationId),
    archiveTarget: (targetId, archived) => gateway().archiveTarget(targetId, archived),
    getProjectArtwork: (targetId, revision, online, signal) => gateway().getProjectArtwork(targetId, revision, online, signal),
    getProjectDirectoryReview: (targetId, revision, signal) => gateway().getProjectDirectoryReview(targetId, revision, signal),
    listReviewedSshProjectDirectories: (review, path, signal) => gateway().listReviewedSshProjectDirectories(review, path, signal),
    getTaskBatchPreview: (scope, archived, sessionIds) => gateway().getTaskBatchPreview(scope, archived, sessionIds),
    getProjectArchivePreview: (targetId, signal) => gateway().getProjectArchivePreview(targetId, signal),
    archiveProjectKeepingFiles: (targetId, preview) => gateway().archiveProjectKeepingFiles(targetId, preview),
    deleteTarget: (targetId, deleteManagedWorkspace) => gateway().deleteTarget(targetId, deleteManagedWorkspace),
    setWorkspaceTrust: (workspaceId, trusted) => gateway().setWorkspaceTrust(workspaceId, trusted),
    addExtraDirectory: (workspaceId, serverPath, access) => gateway().addExtraDirectory(workspaceId, serverPath, access),
    removeExtraDirectory: (extraDirectoryId) => gateway().removeExtraDirectory(extraDirectoryId),
    setModel: (sessionId, providerId, modelId, effort, fastMode) => gateway().setModel(sessionId, providerId, modelId, effort, fastMode),
    getSessionRuntimeControl: sessionId => gateway().getSessionRuntimeControl?.(sessionId)
      ?? Promise.reject(new Error("The task runtime controls are unavailable.")),
    getSessionCodeHostReferences: (sessionId, signal) => gateway().getSessionCodeHostReferences?.(sessionId, signal)
      ?? Promise.reject(new Error("Pull request associations are unavailable.")),
    setSessionCodeHostReferences: (input, signal) => gateway().setSessionCodeHostReferences?.(input, signal)
      ?? Promise.reject(new Error("Pull request associations are unavailable.")),
    withdrawFailedModelSwitch: (sessionId, generation, token) => gateway().withdrawFailedModelSwitch?.(sessionId, generation, token)
      ?? Promise.reject(new Error("The task runtime controls are unavailable.")),
    setRuntimeModel: (sessionId, selection) => gateway().setRuntimeModel?.(sessionId, selection)
      ?? Promise.reject(new Error("The task runtime selection is unavailable.")),
    setPermission: (sessionId, mode) => gateway().setPermission(sessionId, mode),
    setPlanMode: (sessionId, enabled) => gateway().setPlanMode(sessionId, enabled),
    compact: (sessionId, customInstructions, expectedGeneration) => gateway().compact(sessionId, customInstructions, expectedGeneration),
    exportSession,
    exportPortableSession,
    ...portableImportApi,
    getPortableReplacementCleanup: (importedSessionId) => gateway().getPortableReplacementCleanup(importedSessionId),
    reconcilePortableReplacementCleanup: (importedSessionId) => gateway().reconcilePortableReplacementCleanup(importedSessionId),
    retryPortableReplacementCleanup: (importedSessionId, expectedRevision) =>
      gateway().retryPortableReplacementCleanup(importedSessionId, expectedRevision),
    executeUserShell: (sessionId, command, excludeFromContext) => gateway().executeUserShell(sessionId, command, excludeFromContext),
    abortUserShell: (sessionId) => gateway().abortUserShell(sessionId),
    getSessionStatistics: (sessionId, signal) => gateway().getSessionStatistics(sessionId, signal),
    getSessionTree: (sessionId): Promise<NativeSessionTreeView> => gateway().getSessionTree(sessionId),
    navigateSessionBranch,
    forkSession: async (sessionId, entryId, name, sourceMessage) =>
      (sourceMessage?.expectedGeneration === undefined ? gateway() : taskGateway()).forkSession(sessionId, entryId, name, sourceMessage),
    cloneSession: (sessionId, name, sourceMessage) => gateway().cloneSession(sessionId, name, sourceMessage),
    resolveInteraction: (interaction, value) => {
      const current = gateway(), owner = rendererOwner.current;
      const submit = () => current.resolveInteraction(interaction, value);
      return owner?.gateway === current ? owner.approvals.resolve(interaction, value, submit) : submit();
    },
    dismissInteraction: (interaction) => gateway().dismissInteraction(interaction),
    runSchedule: async (scheduleId, operationId) => taskGateway().runSchedule(scheduleId, operationId),
    setScheduleEnabled: async (scheduleId, enabled) => taskGateway().setScheduleEnabled(scheduleId, enabled),
    markScheduleRunRead: async (scheduleId, triggerId, intent) => taskGateway().markScheduleRunRead(scheduleId, triggerId, intent),
    markScheduleRunsRead: async (scheduleId) => taskGateway().markScheduleRunsRead(scheduleId),
    markAllScheduleRunsRead: async () => taskGateway().markAllScheduleRunsRead(),
    deleteScheduleRun: async (scheduleId, triggerId) => taskGateway().deleteScheduleRun(scheduleId, triggerId),
    restartScheduleRun: async (scheduleId, triggerId) => taskGateway().restartScheduleRun(scheduleId, triggerId),
    listPendingProjectAutomations: async (signal) => taskGateway().listPendingProjectAutomations(signal),
    reviewProjectAutomations: async (targetId, signal) => taskGateway().reviewProjectAutomations(targetId, signal),
    reconcileProjectAutomations: async (targetId, decision) => taskGateway().reconcileProjectAutomations(targetId, decision),
    promoteScheduleToProject: async (scheduleId) => taskGateway().promoteScheduleToProject(scheduleId),
    cloneProjectScheduleToUser: async (scheduleId, displayName) => taskGateway().cloneProjectScheduleToUser(scheduleId, displayName),
    removeProjectSchedule: async (scheduleId, keepPersonalCopy) => taskGateway().removeProjectSchedule(scheduleId, keepPersonalCopy),
    saveSchedule: async (scheduleId, draft) => taskGateway().saveSchedule(scheduleId, draft),
    prepareScheduleHook: async (scheduleId, draft, source, signal, operationId) => taskGateway().prepareScheduleHook(scheduleId, draft, source, signal, operationId),
    testScheduleHook: async (scheduleId, draft, signal, operationId) => taskGateway().testScheduleHook(scheduleId, draft, signal, operationId),
    getScheduleHookOperation: async (operationId, signal) => taskGateway().getScheduleHookOperation(operationId, signal),
    listScheduleRunHistory: async (scheduleId, pageToken, pageSize) => taskGateway().listScheduleRunHistory(scheduleId, pageToken, pageSize),
    listScheduleEventSources: async (signal) => taskGateway().listScheduleEventSources(signal),
    listScheduleDeliveryTargets: (targetId, boundSessionId, scheduleId, signal) =>
      taskGateway().listScheduleDeliveryTargets(targetId, boundSessionId, scheduleId, signal),
    getSchedulerRuntime: async (signal) => taskGateway().getSchedulerRuntime(signal),
    ...queueApi,
    restartBrowser: (browserId) => gateway().restartBrowser(browserId),
    openBrowserPage: (browserId, sessionId, url, recoveryPageId, workspaceHtml) => gateway().openBrowserPage(
      browserId,
      sessionId,
      url,
      browserPresentationTarget(snapshotRef.current, browserId),
      recoveryPageId,
      workspaceHtml
    ),
    recoverBrowserPage: (browserId, sessionId, pageId, url) => gateway().recoverBrowserPage(
      browserId,
      sessionId,
      pageId,
      url,
      browserPresentationTarget(snapshotRef.current, browserId)
    ),
    focusBrowserPage: (browserId, pageId) => gateway().focusBrowserPage(browserId, pageId),
    closeBrowserPage: (browserId, pageId) => gateway().closeBrowserPage(browserId, pageId),
    cancelBrowserDownload: (browserId, pageId, transferId) => gateway().cancelBrowserDownload(browserId, pageId, transferId),
    beginBrowserTakeover: (browserId, pageId) => gateway().beginBrowserTakeover(browserId, pageId),
    endBrowserTakeover: (browserId) => gateway().endBrowserTakeover(browserId),
    performBrowserTakeoverAction: (browserId, pageId, action) => gateway().performBrowserTakeoverAction(browserId, pageId, action),
    inspectBrowserCommentTarget: (browserId, pageId, input) => gateway().inspectBrowserCommentTarget(browserId, pageId, input),
    updateBrowserCommentDesign: (browserId, pageId, command) => gateway().updateBrowserCommentDesign(browserId, pageId, command),
    listBrowserActivity: (browserId, pageId) => gateway().listBrowserActivity(browserId, pageId),
    listBrowserTransfers: (browserId, pageId) => gateway().listBrowserTransfers(browserId, pageId),
    listBrowserDownloads: (browserId) => gateway().listBrowserDownloads(browserId),
    uploadBrowserFile: (browserId, pageId, documentId, file, inputHint) => gateway().uploadBrowserFile(browserId, pageId, documentId, file, inputHint),
    approveResource: async (resourceId, discoveredRevision) => catalogGateway().approveResource(resourceId, discoveredRevision),
    discoverProjectResources: async (targetId) => catalogGateway().discoverProjectResources(targetId),
    addResource: async (draft) => catalogGateway().addResource(draft),
    setResourceEnabled: async (resourceId, enabled) => catalogGateway().setResourceEnabled(resourceId, enabled),
    removeResource: async (resourceId) => catalogGateway().removeResource(resourceId),
    ...skillReadApi,
    listSkillLearningRuns: async (signal) => catalogGateway().listSkillLearningRuns(signal),
    getSkillLearningRun: async (runId, signal) => catalogGateway().getSkillLearningRun(runId, signal),
    applySkillLearning: async (run, confirmReplace, signal) => catalogGateway().applySkillLearning(run, confirmReplace, signal),
    discardSkillLearning: async (run, signal) => catalogGateway().discardSkillLearning(run, signal),
    cancelSkillLearning: async (run, signal) => catalogGateway().cancelSkillLearning(run, signal),
    getSkillResourceUsageReport: async (resourceId, timeZone, signal) =>
      catalogGateway().getSkillResourceUsageReport(resourceId, timeZone, signal),
    prepareSkillFileEdit: async (sessionId, key, expectedFileRevision, content, signal) =>
      catalogGateway().prepareSkillFileEdit(sessionId, key, expectedFileRevision, content, signal),
    prepareSkillRename: async (sessionId, name, signal) => catalogGateway().prepareSkillRename(sessionId, name, signal),
    applySkillDraft: async (draft, signal) => catalogGateway().applySkillDraft(draft, signal),
    setSkillEnabled: async (skill, enabled, signal) => catalogGateway().setSkillEnabled(skill, enabled, signal),
    deleteSkill: async (session, confirmation, signal) => catalogGateway().deleteSkill(session, confirmation, signal),
    getSkillMarketGitPreflight: async (signal) => catalogGateway().getSkillMarketGitPreflight(signal),
    addSkillMarketSource: async (source, expectedCatalogRevision, signal) =>
      catalogGateway().addSkillMarketSource(source, expectedCatalogRevision, signal),
    refreshSkillMarketSource: async (sourceId, expectedRevision, signal) =>
      catalogGateway().refreshSkillMarketSource(sourceId, expectedRevision, signal),
    removeSkillMarketSource: async (sourceId, expectedRevision, signal) =>
      catalogGateway().removeSkillMarketSource(sourceId, expectedRevision, signal),
    ...skillMarketReadApi,
    createSkillMarketInstallPlan: async (identity, target, signal) =>
      catalogGateway().createSkillMarketInstallPlan(identity, target, signal),
    getSkillMarketInstallPlan: async (planId, signal) => catalogGateway().getSkillMarketInstallPlan(planId, signal),
    closeSkillMarketInstallPlan: async (planId, signal) => catalogGateway().closeSkillMarketInstallPlan(planId, signal),
    installSkillMarketPlan: async (plan, confirmReplacement, signal) =>
      catalogGateway().installSkillMarketPlan(plan, confirmReplacement, signal),
    listSkillMarketSyncPolicies: async (signal) => catalogGateway().listSkillMarketSyncPolicies(signal),
    listSkillMarketSyncJobs: async (resourceId, signal) => catalogGateway().listSkillMarketSyncJobs(resourceId, signal),
    getSkillMarketSyncJob: async (jobId, signal) => catalogGateway().getSkillMarketSyncJob(jobId, signal),
    enableSkillMarketSync: async (resourceId, expectedResourceRevision, target, signal) =>
      catalogGateway().enableSkillMarketSync(resourceId, expectedResourceRevision, target, signal),
    disableSkillMarketSync: async (policy, signal) => catalogGateway().disableSkillMarketSync(policy, signal),
    enqueueSkillMarketSync: async (policy, signal) => catalogGateway().enqueueSkillMarketSync(policy, signal),
    cancelSkillMarketSync: async (job, signal) => catalogGateway().cancelSkillMarketSync(job, signal),
    retrySkillMarketSync: async (job, signal) => catalogGateway().retrySkillMarketSync(job, signal),
    getCollaborationDirectory,
    createCollaborationScope: async (kind, name, expectedCatalogRevision, signal) =>
      catalogGateway().createCollaborationScope(kind, name, expectedCatalogRevision, signal),
    updateCollaborationScope: async (scope, name, signal) => catalogGateway().updateCollaborationScope(scope, name, signal),
    deleteCollaborationScope: async (scope, signal) => catalogGateway().deleteCollaborationScope(scope, signal),
    updateSkillMarketAccess: async (entry, collaborationRevision, selection, signal) =>
      catalogGateway().updateSkillMarketAccess(entry, collaborationRevision, selection, signal),
    startSkillPublication: async (preview, metadata, access, signal) => catalogGateway().startSkillPublication(preview, metadata, access, signal),
    cancelSkillPublication: async (job, signal) => catalogGateway().cancelSkillPublication(job, signal),
    retrySkillPublication: async (job, signal) => catalogGateway().retrySkillPublication(job, signal),
    listSessionResources: async (sessionId, signal) => catalogGateway().listSessionResources(sessionId, signal),
    listRuntimeProcesses: (backendId, signal) => gateway().listRuntimeProcesses(backendId, signal),
    getUsageHistory: (days, backendId, providerId, signal) => gateway().getUsageHistory(days, backendId, providerId, signal),
    getUsageReport: usageApi.getUsageReport,
    ...sshKeyApi,
    ...modelPriceApi,
    terminateRuntimeProcess: (process) => gateway().terminateRuntimeProcess(process),
    listRuntimeTools: (sessionId) => gateway().listRuntimeTools(sessionId),
    listExtensions: async (options) => catalogGateway().listExtensions(options),
    extensionSettingsApi: () => {
      const original = catalogGateway(), profile = activeProfileRef.current, api = original.extensionSettingsApi?.();
      if (!api || !profile) return;
      const pin = extensionSettingsProfileKey(profile);
      return bindExtensionSettingsOperationJournal(api, requireLocal(localRef.current), profile, () => {
        const liveProfile = activeProfileRef.current;
        if (catalogGateway() !== original || !liveProfile || extensionSettingsProfileKey(liveProfile) !== pin) throw new Error("The plugin settings node connection changed.");
      });
    },
    getExtension: async (extensionId, sessionId, signal, includeProjectDisabled) => catalogGateway().getExtension(extensionId, sessionId, signal, includeProjectDisabled),
    openExtensionMainView: async (extensionId, expectedRevision, signal) =>
      catalogGateway().openExtensionMainView(extensionId, expectedRevision, signal),
    openExtensionTaskView: async (extensionId, expectedRevision, sessionId, signal) =>
      catalogGateway().openExtensionTaskView(extensionId, expectedRevision, sessionId, signal),
    callExtensionComposer: async (input, signal) => {
      const gateway = catalogGateway();
      if (!gateway.callExtensionComposer) throw new Error("Plugin composer providers are unavailable.");
      const result = await gateway.callExtensionComposer(input, signal);
      signal.throwIfAborted();
      if (catalogGateway() !== gateway) throw new Error("The plugin connection changed.");
      return result;
    },
    observeExtensionStatus: async function* (input, signal) {
      const gateway = catalogGateway();
      if (!gateway.observeExtensionStatus) throw new Error("Live plugin status is unavailable.");
      for await (const response of gateway.observeExtensionStatus(input, signal)) {
        signal.throwIfAborted();
        if (catalogGateway() !== gateway) throw new Error("The plugin connection changed.");
        yield response;
      }
    },
    runExtensionHostUi: async (input, signal) => {
      const gateway = catalogGateway();
      if (!gateway.runExtensionHostUi) throw new Error("Plugin controls are unavailable.");
      const result = await gateway.runExtensionHostUi(input, signal);
      if (catalogGateway() !== gateway) throw new Error("The plugin connection changed.");
      return result;
    },
    openExtensionHostUi: async (extensionId, expectedRevision, placement, sessionId, signal, generation, selectedText) => {
      const gateway = catalogGateway();
      if (!gateway.openExtensionHostUi) throw new Error("Plugin host views are unavailable.");
      return gateway.openExtensionHostUi(extensionId, expectedRevision, placement, sessionId, signal, generation, selectedText);
    },
    listExtensionTaskPages: async signal => {
      const gateway = catalogGateway();
      if (!gateway.listExtensionTaskPages) throw new Error("Plugin pages are unavailable.");
      return gateway.listExtensionTaskPages(signal);
    },
    updateExtensionTaskPage: async (page, change, signal) => {
      const gateway = catalogGateway();
      if (!gateway.updateExtensionTaskPage) throw new Error("Plugin pages are unavailable.");
      return gateway.updateExtensionTaskPage(page, change, signal);
    },
    watchExtensionTaskViews: async (focusedSessionId, signal, onOpen) =>
      catalogGateway().watchExtensionTaskViews(focusedSessionId, signal, onOpen),
    getExtensionMainViewSurface: async (surfaceId, signal, keepAlive, interactionAgeMs) => catalogGateway().getExtensionMainViewSurface(surfaceId, signal, keepAlive, interactionAgeMs),
    requestExtensionForm: (surfaceId, spec, signal) => catalogGateway().requestExtensionForm(surfaceId, spec, signal),
    closeExtensionMainView: async (surfaceId, signal) => catalogGateway().closeExtensionMainView(surfaceId, signal),
    getExtensionLibraryOverview: async (extensionId, expectedRevision, signal) =>
      catalogGateway().getExtensionLibraryOverview(extensionId, expectedRevision, signal),
    validateExtensionLibraryLocation: async (extensionId, expectedRevision, candidate, signal) =>
      catalogGateway().validateExtensionLibraryLocation(extensionId, expectedRevision, candidate, signal),
    relocateExtensionLibrary: async (extensionId, expectedRevision, destination, signal) =>
      catalogGateway().relocateExtensionLibrary(extensionId, expectedRevision, destination, signal),
    rebindExtensionLibrary: async (extensionId, expectedRevision, candidate, signal) =>
      catalogGateway().rebindExtensionLibrary(extensionId, expectedRevision, candidate, signal),
    unbindExtensionLibrary: async (extensionId, expectedRevision, signal) =>
      catalogGateway().unbindExtensionLibrary(extensionId, expectedRevision, signal),
    repairExtensionLibraryState: async (signal) => catalogGateway().repairExtensionLibraryState(signal),
    repairExtensionLibraryMetadata: async (extensionId, expectedRevision, signal) =>
      catalogGateway().repairExtensionLibraryMetadata(extensionId, expectedRevision, signal),
    trashExtensionLibrary: async (extensionId, expectedRevision, confirmation, signal) =>
      catalogGateway().trashExtensionLibrary(extensionId, expectedRevision, confirmation, signal),
    listExtensionLibraryTrash: async (extensionId, signal) => catalogGateway().listExtensionLibraryTrash(extensionId, signal),
    restoreExtensionLibraryTrash: async (trashId, confirmation, destination, signal) =>
      catalogGateway().restoreExtensionLibraryTrash(trashId, confirmation, destination, signal),
    purgeExtensionLibraryTrash: async (trashId, confirmation, signal) =>
      catalogGateway().purgeExtensionLibraryTrash(trashId, confirmation, signal),
    listExtensionLibraryGrace: async (extensionId, signal) => catalogGateway().listExtensionLibraryGrace(extensionId, signal),
    rollbackExtensionLibrary: async (extensionId, expectedRevision, graceId, signal) =>
      catalogGateway().rollbackExtensionLibrary(extensionId, expectedRevision, graceId, signal),
    purgeExpiredExtensionLibraries: async (signal) => catalogGateway().purgeExpiredExtensionLibraries(signal),
    openExtensionLibrary: async (extensionId, expectedRevision, surfaceId, signal) =>
      catalogGateway().openExtensionLibrary(extensionId, expectedRevision, surfaceId, signal),
    callExtensionLibrary: async (sessionId, call, signal, source) => catalogGateway().callExtensionLibrary(sessionId, call, signal, source),
    closeExtensionLibrary: async (sessionId, signal) => catalogGateway().closeExtensionLibrary(sessionId, signal),
    getExtensionPackagePreview: async (extensionId, expectedRevision, backendId, signal) =>
      catalogGateway().getExtensionPackagePreview(extensionId, expectedRevision, backendId, signal),
    getExtensionAttachmentPreview: async (attachment, backendId, signal) => {
      const current = catalogGateway();
      if (!current.getExtensionAttachmentPreview || !current.adoptExtensionAttachment) throw new Error("Package attachments are unavailable.");
      return current.getExtensionAttachmentPreview(attachment, backendId, signal);
    },
    adoptExtensionAttachment: async (preview, allowSourceReplacement, signal) => {
      const current = catalogGateway();
      if (!current.adoptExtensionAttachment) throw new Error("Package attachments are unavailable.");
      return current.adoptExtensionAttachment(preview, allowSourceReplacement, signal);
    },
    adoptExtensionPackage: async (preview, allowSourceReplacement, signal) =>
      catalogGateway().adoptExtensionPackage(preview, allowSourceReplacement, signal),
    removeExtensionPackage: async (extensionId, expectedRevision, signal) =>
      catalogGateway().removeExtensionPackage(extensionId, expectedRevision, signal),
    getExtensionPackageExportPreview: async (extensionId, expectedRevision, signal) =>
      catalogGateway().getExtensionPackageExportPreview(extensionId, expectedRevision, signal),
    listExtensionPackageExports: async (extensionId, signal) => catalogGateway().listExtensionPackageExports(extensionId, signal),
    getExtensionPackageExport: async (exportId, signal) => catalogGateway().getExtensionPackageExport(exportId, signal),
    startExtensionPackageExport: async (preview, signal) => catalogGateway().startExtensionPackageExport(preview, signal),
    cancelExtensionPackageExport: async (exportId, expectedRevision, signal) =>
      catalogGateway().cancelExtensionPackageExport(exportId, expectedRevision, signal),
    getExtensionSourceGitPreflight: async (signal) => catalogGateway().getExtensionSourceGitPreflight(signal),
    listExtensionSources: async (signal) => catalogGateway().listExtensionSources(signal),
    addExtensionSource: async (source, expectedCatalogRevision) => catalogGateway().addExtensionSource(source, expectedCatalogRevision),
    refreshExtensionSource: async (sourceId, expectedRevision) => catalogGateway().refreshExtensionSource(sourceId, expectedRevision),
    removeExtensionSource: async (sourceId, expectedRevision) => catalogGateway().removeExtensionSource(sourceId, expectedRevision),
    listExtensionProjects: async (signal) => catalogGateway().listExtensionProjects(signal),
    resolveExtensionProject: async (path, signal) => catalogGateway().resolveExtensionProject(path, signal),
    getExtensionProjectState: async (projectId, signal) => catalogGateway().getExtensionProjectState(projectId, signal),
    listExtensionProjectDirectories: async (path, signal) => catalogGateway().listProjectDirectories(path, signal),
    setExtensionEnabled: async (extensionId, enabled, expectedRevision, project) => catalogGateway().setExtensionEnabled(extensionId, enabled, expectedRevision, project),
    clearExtensionUsage: async (extensionId, expectedRevision, expectedHistoryGeneration) => catalogGateway().clearExtensionUsage(extensionId, expectedRevision, expectedHistoryGeneration),
    setExtensionSidebarVisible: async (extensionId, visible, expectedRevision) => catalogGateway().setExtensionSidebarVisible(extensionId, visible, expectedRevision),
    beginExtensionSetup: async (extensionId, expectedRevision) => catalogGateway().beginExtensionSetup(extensionId, expectedRevision),
    submitExtensionSetupInteraction: async (extensionId, attemptId, fieldId, value, expectedRevision) =>
      catalogGateway().submitExtensionSetupInteraction(extensionId, attemptId, fieldId, value, expectedRevision),
    saveExtensionSetupCredential: async (extensionId, attemptId, fieldId, kind, secret, expectedRevision, signal) =>
      catalogGateway().saveExtensionSetupCredential(extensionId, attemptId, fieldId, kind, secret, expectedRevision, signal),
    completeExtensionSetup: async (extensionId, attemptId, expectedRevision) =>
      catalogGateway().completeExtensionSetup(extensionId, attemptId, expectedRevision),
    cancelExtensionSetup: async (extensionId, attemptId, expectedRevision) =>
      catalogGateway().cancelExtensionSetup(extensionId, attemptId, expectedRevision),
    revokeExtensionSetup: async (extensionId, expectedRevision) => catalogGateway().revokeExtensionSetup(extensionId, expectedRevision),
    listBackgroundTasks: (sessionId, signal) => gateway().listBackgroundTasks(sessionId, signal),
    getBackgroundTaskOutput: (sessionId, backgroundTaskId, signal) => gateway().getBackgroundTaskOutput(sessionId, backgroundTaskId, signal),
    cancelBackgroundTask: (sessionId, backgroundTaskId) => gateway().cancelBackgroundTask(sessionId, backgroundTaskId),
    listSubagentRuns: (sessionId, state, pageToken, pageSize) => gateway().listSubagentRuns(sessionId, state, pageToken, pageSize),
    getSubagentRun: (sessionId, subagentRunId) => gateway().getSubagentRun(sessionId, subagentRunId),
    listSubagentTranscript: (sessionId, subagentRunId, childId, pageToken, pageSize) => gateway().listSubagentTranscript(sessionId, subagentRunId, childId, pageToken, pageSize),
    controlSubagent: (sessionId, subagentRunId, action, message, childId) => gateway().controlSubagent(sessionId, subagentRunId, action, message, childId),
    searchSessionMessages: (query, pageToken, pageSize, scope, filters) => gateway().searchSessionMessages(query, pageToken, pageSize, scope, filters),
    searchAllSessionMessages: (query, options) => gateway().searchAllSessionMessages(query, options),
    searchRemoteSessionMessages,
    loadSessionTimelinePage: (sessionId, beforeCursor, limit) => gateway().loadSessionTimelinePage(sessionId, beforeCursor, limit),
    loadSessionTimelineAround: async (sessionId, eventId, limit) => taskGateway().loadSessionTimelineAround(sessionId, eventId, limit),
    listWorkspaceEntries: (workspaceId, parentPath, options) => gateway().listWorkspaceEntries(workspaceId, parentPath, options),
    listWorkspaceEntryPage: (workspaceId, parentPath, pageToken, pageSize, options) => gateway().listWorkspaceEntryPage(workspaceId, parentPath, pageToken, pageSize, options),
    listWorkspaceFiles: (workspaceId, signal) => gateway().listWorkspaceFiles(workspaceId, signal),
    watchWorkspaceFileChanges: (scope, signal) => gateway().watchWorkspaceFileChanges(scope, signal),
    readWorkspaceFile,
    downloadWorkspaceFile: artifactGateway?.downloadWorkspaceFile === undefined ? undefined : downloadWorkspaceFile,
    readWorkspaceSpreadsheetPreview,
    downloadWorkspaceDirectory: artifactGateway?.downloadWorkspaceDirectory === undefined ? undefined : downloadWorkspaceDirectory,
    peekWorkspaceFile: (workspaceId, path) => artifactGateway?.peekWorkspaceFile?.(workspaceId, path),
    readWorkspaceHtmlSnapshot,
    writeWorkspaceTextFile: (workspaceId, draft) => gateway().writeWorkspaceTextFile(workspaceId, draft),
    searchWorkspace: (workspaceId, query) => gateway().searchWorkspace(workspaceId, query),
    searchWorkspacePage: (workspaceId, request, signal) => gateway().searchWorkspacePage(workspaceId, request, signal),
    streamWorkspaceSearch: (workspaceId, query, caseSensitive, signal) => gateway().streamWorkspaceSearch(workspaceId, query, caseSensitive, signal),
    createWorkspaceEntry: (draft) => gateway().createWorkspaceEntry(draft),
    moveWorkspaceEntry: (draft) => gateway().moveWorkspaceEntry(draft),
    deleteWorkspaceEntry: (draft) => gateway().deleteWorkspaceEntry(draft),
    copyWorkspaceEntry: (draft) => gateway().copyWorkspaceEntry(draft),
    getWorkspaceDiff: (workspaceId, query) => gateway().getWorkspaceDiff(workspaceId, query),
    getWorkspaceGitStatus: (workspaceId, signal) => gateway().getWorkspaceGitStatus(workspaceId, signal),
    getWorkspaceGitReviewSources: (workspaceId, query) => gateway().getWorkspaceGitReviewSources(workspaceId, query),
    previewWorkspaceLocalMerge: (...args) => gateway().previewWorkspaceLocalMerge(...args),
    mergeWorkspaceBranch: (...args) => gateway().mergeWorkspaceBranch(...args),
    readWorkspaceDiffFile: (workspaceId, file, diff) => gateway().readWorkspaceDiffFile(workspaceId, file, diff),
    readWorkspaceDiffImage: (workspaceId, file, diff) => gateway().readWorkspaceDiffImage(workspaceId, file, diff),
    applyWorkspaceDiffHunk: (workspaceId, draft) => gateway().applyWorkspaceDiffHunk(workspaceId, draft),
    commitWorkspaceDiff: (workspaceId, draft) => gateway().commitWorkspaceDiff(workspaceId, draft),
    pushWorkspaceBranch: (workspaceId, draft) => gateway().pushWorkspaceBranch(workspaceId, draft),
    listWorkspaceChangeSets,
    previewWorkspaceRewind,
    executeWorkspaceRewind,
    restartBackend: (backendId) => gateway().restartBackend(backendId),
    probeLocalBackendRuntime: (backendId, signal) => gateway().probeLocalBackendRuntime(backendId, signal),
    installLocalBackendRuntime: (backendId, requestId, expectedGeneration, repair, signal) => gateway().installLocalBackendRuntime(backendId, requestId, expectedGeneration, repair, signal),
    cancelLocalBackendRuntimeInstall: (backendId, requestId) => gateway().cancelLocalBackendRuntimeInstall(backendId, requestId),
    updateBackendSettings: (backendId, patch) => gateway().updateBackendSettings(backendId, patch),
    ...deviceNameApi,
    ...hostedAgentApi,
    piReleases,
    setDeviceRemoteControlEnabled: (enabled) => gateway().setDeviceRemoteControlEnabled(enabled),
    setDeviceControlTargetEnabled: (targetDeviceId, enabled) => gateway().setDeviceControlTargetEnabled(targetDeviceId, enabled),
    setDeviceControllerAllowed: (controllerDeviceId, allowed) => gateway().setDeviceControllerAllowed(controllerDeviceId, allowed),
    revokeDevice,
    taskActivity,
    logoutConnection,
    saveProvider,
    reviewProviderUpdate,
    reviewProviderRemoval,
    previewProviderModels,
    testProviderDraftConnection,
    testProviderConnection,
    localProviderImport,
    deleteProvider: (providerId, reviewId) => gateway().deleteProvider(providerId, reviewId),
    refreshProviderModels: (backendId, providerId, automatic) => gateway().refreshProviderModels(backendId, providerId, automatic),
    confirmProviderModelWithdrawals: (review, modelIds, operationId) => gateway().confirmProviderModelWithdrawals(review, modelIds, operationId),
    refreshManagedModelRuntimes: (signal) => gateway().refreshManagedModelRuntimes(signal),
    ensureManagedModelRuntimeProvider: (runtimeId) => gateway().ensureManagedModelRuntimeProvider(runtimeId),
    stopManagedModelRuntime: (runtimeId) => gateway().stopManagedModelRuntime(runtimeId),
    restartManagedModelRuntime: (runtimeId) => gateway().restartManagedModelRuntime(runtimeId),
    listManagedModelRepositoryFiles: (runtimeId, repository, signal) => gateway().listManagedModelRepositoryFiles(runtimeId, repository, signal),
    downloadManagedRepositoryModel: (runtimeId, model) => gateway().downloadManagedRepositoryModel(runtimeId, model),
    controlManagedRepositoryDownload: (runtimeId, transferId, model, action) => gateway().controlManagedRepositoryDownload(runtimeId, transferId, model, action),
    getManagedModelContext: (runtimeId, target, signal) => gateway().getManagedModelContext(runtimeId, target, signal),
    getModelWorkingContext: (target, signal) => gateway().getModelWorkingContext(target, signal),
    getModelImageInputOverride: (target, signal) => gateway().getModelImageInputOverride(target, signal),
    setModelImageInputOverride: (target, observed, enabled, signal) => gateway().setModelImageInputOverride(target, observed, enabled, signal),
    setModelWorkingContext: (target, observed, tokens, signal) => gateway().setModelWorkingContext(target, observed, tokens, signal),
    resetModelWorkingContext: (target, observed, signal) => gateway().resetModelWorkingContext(target, observed, signal),
    setModelAutoCompactionThreshold: (target, observed, percent, signal) => gateway().setModelAutoCompactionThreshold(target, observed, percent, signal),
    setManagedModelContext: (runtimeId, target, tokens) => gateway().setManagedModelContext(runtimeId, target, tokens),
    resetManagedModelContext: (runtimeId, target) => gateway().resetManagedModelContext(runtimeId, target),
    startManagedModelRuntime: (runtimeId) => gateway().startManagedModelRuntime(runtimeId),
    installManagedModelRuntime: (runtimeId) => gateway().installManagedModelRuntime(runtimeId),
    cancelManagedModelRuntimeInstall: (runtimeId) => gateway().cancelManagedModelRuntimeInstall(runtimeId),
    pullManagedModel: (runtimeId, modelName) => gateway().pullManagedModel(runtimeId, modelName),
    pauseManagedModelPull: (runtimeId, modelName) => gateway().pauseManagedModelPull(runtimeId, modelName),
    resumeManagedModelPull: (runtimeId, modelName) => gateway().resumeManagedModelPull(runtimeId, modelName),
    cancelManagedModelPull: (runtimeId, modelName) => gateway().cancelManagedModelPull(runtimeId, modelName),
    deleteManagedModel: (runtimeId, modelName) => gateway().deleteManagedModel(runtimeId, modelName),
    ...providerLoginApi,
    refreshProviderCredential: (backendId, providerId) => gateway().refreshProviderCredential(backendId, providerId),
    logoutProvider: (backendId, providerId, reviewId) => gateway().logoutProvider(backendId, providerId, reviewId),
    saveProviderCredentialSurface: (backendId, providerId, surfaceId, secret) => gateway().saveProviderCredentialSurface(backendId, providerId, surfaceId, secret),
    clearProviderCredentialSurface: (backendId, providerId, surfaceId) => gateway().clearProviderCredentialSurface(backendId, providerId, surfaceId),
    deleteCredential: (credentialId) => gateway().deleteCredential(credentialId),
    getPartnerDirectory: (signal) => gateway().getPartnerDirectory(signal),
    listPartners: async (lifecycle, signal) => gateway().listPartners(lifecycle, signal),
    partnerRoutineApi: (partnerId, ownerKey) => gateway().partnerRoutineApi(partnerId, ownerKey),
    partnerAutonomyApi: ownerKey => {
      const api = gateway().partnerAutonomyApi?.(ownerKey);
      if (api === undefined) throw new Error("Task observations are unavailable for this connection.");
      return api;
    },
    partnerMessagingApi: ownerKey => {
      const api = gateway().partnerMessagingApi?.(ownerKey);
      if (api === undefined) throw new Error("Partner messaging is unavailable for this connection.");
      return api;
    },
    partnerGroupApi: ownerKey => gateway().partnerGroupApi(ownerKey),
    mcpAppApi: () => gateway().mcpAppApi(),
    extensionCardApi: () => gateway().extensionCardApi(),
    extensionNetworkApi: () => catalogGateway().extensionNetworkApi(),
    extensionOAuthApi: () => catalogGateway().extensionOAuthApi(),
    extensionTaskApi: () => catalogGateway().extensionTaskApi?.(),
    uploadPartnerGroupFile: (file, signal) => gateway().uploadPartnerGroupFile(file, signal),
    partnerMemoryApi: (partnerId, ownerKey) => gateway().partnerMemoryApi(partnerId, ownerKey),
    partnerSkillsApi: (partnerId, ownerKey) => gateway().partnerSkillsApi(partnerId, ownerKey),
    partnerConnectionsApi: (partnerId, ownerKey) => gateway().partnerConnectionsApi(partnerId, ownerKey),
    partnerImportApi: ownerKey => gateway().partnerImportApi(ownerKey),
    partnerHomeApi: ownerKey => gateway().partnerHomeApi(ownerKey),
    readPartnerWorkingStatus: async (partnerId, status, locale, signal) => gateway().readPartnerWorkingStatus(partnerId, status, locale, signal),
    getPartner: (partnerId, signal) => gateway().getPartner(partnerId, signal),
    createPartner: (expectedDirectoryRevision, draft, requestId, signal) =>
      gateway().createPartner(expectedDirectoryRevision, draft, requestId, signal),
    getPartnerCreation: (requestId, signal) => gateway().getPartnerCreation(requestId, signal),
    readPartnerAvatar: async (partnerId, revision, image, signal) => gateway().readPartnerAvatar(partnerId, revision, image, signal),
    retirePartnerCreation: (requestId, signal) => gateway().retirePartnerCreation(requestId, signal),
    updatePartner: (partnerId, expectedRevision, patch, signal) =>
      gateway().updatePartner(partnerId, expectedRevision, patch, signal),
    setPartnerPinned: (partnerId, expectedRevision, pinned, signal) =>
      gateway().setPartnerPinned(partnerId, expectedRevision, pinned, signal),
    setPartnerHidden: (partnerId, expectedRevision, hidden, signal) =>
      gateway().setPartnerHidden(partnerId, expectedRevision, hidden, signal),
    setPartnerLifecycle: (partnerId, expectedRevision, lifecycle, signal) =>
      gateway().setPartnerLifecycle(partnerId, expectedRevision, lifecycle, signal),
    deletePartner: (requestId, partnerId, expectedRevision, confirmName, keepLocalProject, signal) =>
      gateway().deletePartner(requestId, partnerId, expectedRevision, confirmName, keepLocalProject, signal),
    getPartnerDeletion: (requestId, signal) => gateway().getPartnerDeletion(requestId, signal),
    getPartnerRestartControls: (partnerId, signal) => gateway().getPartnerRestartControls(partnerId, signal),
    restartPartner: (requestId, partnerId, revision, signal) => gateway().restartPartner(requestId, partnerId, revision, signal),
    getPartnerRestart: (requestId, signal) => gateway().getPartnerRestart(requestId, signal),
    retryPartnerRestart: (requestId, signal) => gateway().retryPartnerRestart(requestId, signal),
    retirePartnerRestart: (requestId, signal) => gateway().retirePartnerRestart(requestId, signal),
    retirePartnerDeletion: (requestId, signal) => gateway().retirePartnerDeletion(requestId, signal),
    retryPartnerDeletion: (requestId, signal) => gateway().retryPartnerDeletion(requestId, signal),
    retryPartnerInitialization: (partnerId, expectedRevision, signal) =>
      gateway().retryPartnerInitialization(partnerId, expectedRevision, signal),
    updatePartnerDefaults: (expectedDirectoryRevision, capabilities, signal) =>
      gateway().updatePartnerDefaults(expectedDirectoryRevision, capabilities, signal),
    listPartnerSessions: (partnerId, signal) => gateway().listPartnerSessions(partnerId, signal),
    getPartnerTopic: (sessionId, signal) => {
      const original = gateway();
      if (!original.getPartnerTopic) return Promise.reject(new Error("Partner topics are unavailable on this connection."));
      return original.getPartnerTopic(sessionId, signal);
    },
    ensurePartnerTopic: (operationId, partnerId, revision, root, signal) => {
      const original = gateway();
      if (!original.ensurePartnerTopic) return Promise.reject(new Error("Partner topics are unavailable on this connection."));
      return original.ensurePartnerTopic(operationId, partnerId, revision, root, signal);
    },
    listPartnerSessionTasks: (partnerId, signal) => gateway().listPartnerSessionTasks(partnerId, signal),
    controlPartnerSessionTask: (partnerId, revision, task, action, signal) => gateway().controlPartnerSessionTask(partnerId, revision, task, action, signal),
    recordViewedPartnerReply: (row, signal) => gateway().recordViewedPartnerReply(row, signal),
    listPartnerPrivateThreads: (partnerId, signal) => gateway().listPartnerPrivateThreads(partnerId, signal),
    getPartnerPrivateThread: async (partnerId, threadId, signal) =>
      gateway().getPartnerPrivateThread(partnerId, threadId, signal),
    markPartnerPrivateThreadRead: (partnerId, threadId, throughSequence, signal, otherPartnerId) =>
      gateway().markPartnerPrivateThreadRead(partnerId, threadId, throughSequence, signal, otherPartnerId),
    listPartnerDelegations: (partnerId, signal) => gateway().listPartnerDelegations(partnerId, signal),
    getPartnerDelegation: (partnerId, delegationId, signal) =>
      gateway().getPartnerDelegation(partnerId, delegationId, signal),
    cancelPartnerDelegation: (partnerId, delegationId, expectedRevision, signal) =>
      gateway().cancelPartnerDelegation(partnerId, delegationId, expectedRevision, signal),
    getPartnerWorkbench: async (partnerId, signal) => gateway().getPartnerWorkbench(partnerId, signal),
    addPartnerWorkbenchProject: (owner, expectedRevision, path, signal) => gateway().addPartnerWorkbenchProject(owner, expectedRevision, path, signal),
    removePartnerWorkbenchProject: (owner, expectedRevision, path, signal) => gateway().removePartnerWorkbenchProject(owner, expectedRevision, path, signal),
    setPartnerWorkbenchJudgment: (owner, expectedRevision, judgment, signal) => gateway().setPartnerWorkbenchJudgment(owner, expectedRevision, judgment, signal),
    getPartnerWorkbenchDetail: async (owner, taskId, signal) => gateway().getPartnerWorkbenchDetail(owner, taskId, signal),
    resolvePartnerWorkbenchReference: (owner, ref, signal) => gateway().resolvePartnerWorkbenchReference(owner, ref, signal),
    readPartnerWorkbenchDocument: (owner, path, signal) => gateway().readPartnerWorkbenchDocument(owner, path, signal),
    listWorkerDispatches: async (sessionId, generation, runIds, signal) =>
      await gateway().listWorkerDispatches?.(sessionId, generation, runIds, signal) ?? [],
    listCollaborationGoals: (sessionId, includeArchived, signal) =>
      gateway().listCollaborationGoals(sessionId, includeArchived, signal),
    listCollaborationPartners: (id, generation, signal) => gateway().listCollaborationPartners?.(id, generation, signal) ?? Promise.resolve([]),
    listDraftCollaborationPartners: (lead, targetId, signal) => gateway().listDraftCollaborationPartners?.(lead, targetId, signal) ?? Promise.resolve([]),
    getCollaborationGoal: (goalId, viewerSessionId, signal) =>
      gateway().getCollaborationGoal(goalId, viewerSessionId, signal),
    createCollaborationGoal: (...args) => gateway().createCollaborationGoal(...args),
    setCollaborationGoalStatus: (goal, status, signal) => gateway().setCollaborationGoalStatus(goal, status, signal),
    previewCollaborationWorkerProject: (...args) => {
      const current = gateway();
      if (!current.previewCollaborationWorkerProject) return Promise.reject(new Error("Worker project preview is unavailable."));
      return current.previewCollaborationWorkerProject(...args);
    },
    listCollaborationExecutionTargets: (goal, device, signal, directory) => {
      const current = gateway();
      if (!current.listCollaborationExecutionTargets) return Promise.reject(new Error("Worker execution computers are unavailable."));
      return current.listCollaborationExecutionTargets(goal, device, signal, directory);
    },
    readTeamLeadInput: async (record, signal) => {
      const current = gateway();
      const outcome = await current.readTaskInput?.(record, signal);
      signal.throwIfAborted();
      return current === gateway() && outcome === "accepted";
    },
    readTeamOperation: (operationId, signal) => {
      const current = gateway();
      if (!current.readTeamOperation) return Promise.reject(new Error("Worker receipts are unavailable."));
      return current.readTeamOperation(operationId, signal);
    },
    managePairedWorker: (goal, operationId, action, signal, recover) => {
      const current = gateway();
      if (!current.managePairedWorker) return Promise.reject(new Error("Paired Workers are unavailable."));
      return current.managePairedWorker(goal, operationId, action, signal, recover);
    },
    createCollaborationWorker: (...args) => gateway().createCollaborationWorker(...args),
    updateCollaborationWorker: (goal, worker, patch, signal) =>
      gateway().updateCollaborationWorker(goal, worker, patch, signal),
    focusCollaborationWorker: (goal, worker, signal) => gateway().focusCollaborationWorker(goal, worker, signal),
    wakeCollaborationWorker: (goal, worker, signal) => gateway().wakeCollaborationWorker(goal, worker, signal),
    stopCollaborationWorker: (goal, worker, signal) => gateway().stopCollaborationWorker(goal, worker, signal),
    releaseCollaborationWorker: (goal, worker, signal) => gateway().releaseCollaborationWorker(goal, worker, signal),
    archiveCollaborationWorker: (goal, worker, signal) => gateway().archiveCollaborationWorker(goal, worker, signal),
    sendCollaborationWorkerMessage: (...args) => gateway().sendCollaborationWorkerMessage(...args),
    interruptCollaborationWorker: (goal, worker, message, signal) =>
      gateway().interruptCollaborationWorker(goal, worker, message, signal),
    editCollaborationDispatch: (dispatch, queueItem, message, signal) =>
      gateway().editCollaborationDispatch(dispatch, queueItem, message, signal),
    cancelCollaborationDispatch: (dispatch, queueItem, signal) =>
      gateway().cancelCollaborationDispatch(dispatch, queueItem, signal),
    mergeCollaborationDispatches: (goal, worker, entries, signal) =>
      gateway().mergeCollaborationDispatches(goal, worker, entries, signal),
    getContactDirectory: (signal) => gateway().getContactDirectory(signal),
    setContactDirectoryEnabled: (expectedRevision, enabled, signal) =>
      gateway().setContactDirectoryEnabled(expectedRevision, enabled, signal),
    listContacts: (options, signal) => gateway().listContacts(options, signal),
    getContact: (contactId, signal) => gateway().getContact(contactId, signal),
    findSimilarContacts: (contact, signal) => gateway().findSimilarContacts(contact, signal),
    createContact: (expectedDirectoryRevision, contact, confirmedNameCandidateIds, signal) =>
      gateway().createContact(expectedDirectoryRevision, contact, confirmedNameCandidateIds, signal),
    updateContact: (contactId, expectedRevision, patch, signal) =>
      gateway().updateContact(contactId, expectedRevision, patch, signal),
    confirmContact: (contactId, expectedRevision, signal) => gateway().confirmContact(contactId, expectedRevision, signal),
    deleteContact: (contactId, expectedRevision, signal) => gateway().deleteContact(contactId, expectedRevision, signal),
    addContactIdentity: (contactId, expectedContactRevision, identity, signal) =>
      gateway().addContactIdentity(contactId, expectedContactRevision, identity, signal),
    removeContactIdentity: (contactId, expectedContactRevision, contactIdentityId, signal) =>
      gateway().removeContactIdentity(contactId, expectedContactRevision, contactIdentityId, signal),
    appendContactEvent: (contactId, expectedContactRevision, event, signal) =>
      gateway().appendContactEvent(contactId, expectedContactRevision, event, signal),
    removeContactEvent: (contactId, expectedContactRevision, contactEventId, signal) =>
      gateway().removeContactEvent(contactId, expectedContactRevision, contactEventId, signal),
    listContactGroups: (signal) => gateway().listContactGroups(signal),
    createContactGroup: (expectedDirectoryRevision, name, description, signal) =>
      gateway().createContactGroup(expectedDirectoryRevision, name, description, signal),
    updateContactGroup: (contactGroupId, expectedRevision, name, description, signal) =>
      gateway().updateContactGroup(contactGroupId, expectedRevision, name, description, signal),
    deleteContactGroup: (contactGroupId, expectedRevision, signal) =>
      gateway().deleteContactGroup(contactGroupId, expectedRevision, signal),
    setContactGroupMembership: (contactId, expectedContactRevision, contactGroupId, member, signal) =>
      gateway().setContactGroupMembership(contactId, expectedContactRevision, contactGroupId, member, signal),
    addContactRelation: (fromContactId, expectedFromRevision, toContactId, relation, note, signal) =>
      gateway().addContactRelation(fromContactId, expectedFromRevision, toContactId, relation, note, signal),
    updateContactRelation: (ownerContactId, expectedOwnerRevision, contactRelationId, expectedRelationRevision, relation, note, signal) =>
      gateway().updateContactRelation(ownerContactId, expectedOwnerRevision, contactRelationId, expectedRelationRevision, relation, note, signal),
    removeContactRelation: (ownerContactId, expectedOwnerRevision, contactRelationId, signal) =>
      gateway().removeContactRelation(ownerContactId, expectedOwnerRevision, contactRelationId, signal),
    scanContactDuplicates: (limit, signal) => gateway().scanContactDuplicates(limit, signal),
    mergeContacts: (targetContactId, expectedTargetRevision, mergedContactId, expectedMergedRevision, signal) =>
      gateway().mergeContacts(targetContactId, expectedTargetRevision, mergedContactId, expectedMergedRevision, signal),
    previewContactVCardImport: (vcardText, signal) => gateway().previewContactVCardImport(vcardText, signal),
    commitContactVCardImport: (previewId, expectedDirectoryRevision, decisions, signal) =>
      gateway().commitContactVCardImport(previewId, expectedDirectoryRevision, decisions, signal),
    previewSystemContactImport: (signal) => gateway().previewSystemContactImport(signal),
    commitSystemContactImport: (previewId, expectedDirectoryRevision, decisions, signal) =>
      gateway().commitSystemContactImport(previewId, expectedDirectoryRevision, decisions, signal),
    exportContactsVCard: (contactIds, signal) => gateway().exportContactsVCard(contactIds, signal),
    getContactSyncStatus: (signal) => gateway().getContactSyncStatus(signal),
    setContactSyncEnabled: (expectedConfigurationRevision, enabled, signal) =>
      gateway().setContactSyncEnabled(expectedConfigurationRevision, enabled, signal),
    grantContactSyncPeer: (nodeId, expectedFingerprint, signal) =>
      gateway().grantContactSyncPeer(nodeId, expectedFingerprint, signal),
    revokeContactSyncPeer: (peerId, expectedRevision, signal) =>
      gateway().revokeContactSyncPeer(peerId, expectedRevision, signal),
    syncContactsNow: (peerId, signal) => gateway().syncContactsNow(peerId, signal),
    getMessagingSettings,
    createTelegramMessagingConnection: (ownerProviderUserId, configuration, signal) =>
      gateway().createTelegramMessagingConnection(ownerProviderUserId, configuration, signal),
    createDiscordMessagingConnection: (ownerProviderUserId, configuration, signal) =>
      gateway().createDiscordMessagingConnection(ownerProviderUserId, configuration, signal),
    createDingTalkMessagingConnection: (configuration, signal) =>
      gateway().createDingTalkMessagingConnection(configuration, signal),
    createFeishuMessagingConnection: (channel, configuration, signal) =>
      gateway().createFeishuMessagingConnection(channel, configuration, signal),
    createWeComMessagingConnection: (configuration, signal) =>
      gateway().createWeComMessagingConnection(configuration, signal),
    createWeChatMessagingConnection: (signal) => gateway().createWeChatMessagingConnection(signal),
    createSlackMessagingConnection: (ownerProviderUserId, configuration, signal) =>
      gateway().createSlackMessagingConnection(ownerProviderUserId, configuration, signal),
    createIMessageMessagingConnection: (ownerAddress, configuration, signal) =>
      gateway().createIMessageMessagingConnection?.(ownerAddress, configuration, signal)
        ?? Promise.reject(new Error("iMessage settings are unavailable on this node.")),
    updateIMessageMessagingConfiguration: (connectionId, revision, generation, ownerAddress, configuration, signal) =>
      gateway().updateIMessageMessagingConfiguration?.(connectionId, revision, generation, ownerAddress, configuration, signal)
        ?? Promise.reject(new Error("iMessage settings are unavailable on this node.")),
    beginWeChatAuthorization: (connectionId, expectedRevision, expectedGeneration, signal) =>
      gateway().beginWeChatAuthorization(connectionId, expectedRevision, expectedGeneration, signal),
    getWeChatAuthorization: (attempt, signal) => gateway().getWeChatAuthorization(attempt, signal),
    submitWeChatVerificationCode: (attempt, code, signal) =>
      gateway().submitWeChatVerificationCode(attempt, code, signal),
    cancelWeChatAuthorization: (attempt, signal) => gateway().cancelWeChatAuthorization(attempt, signal),
    saveMessagingCredential: (connectionId, expectedRevision, expectedGeneration, secret, enable, signal) =>
      gateway().saveMessagingCredential(
        connectionId,
        expectedRevision,
        expectedGeneration,
        secret,
        enable,
        signal
      ),
    clearMessagingCredential: (connectionId, expectedRevision, expectedGeneration, signal) =>
      gateway().clearMessagingCredential(connectionId, expectedRevision, expectedGeneration, signal),
    setMessagingConnectionEnabled: (connectionId, expectedRevision, expectedGeneration, enabled, signal) =>
      gateway().setMessagingConnectionEnabled(
        connectionId,
        expectedRevision,
        expectedGeneration,
        enabled,
        signal
      ),
    reconnectDiscordMessagingConnection: (connectionId, expectedRevision, expectedGeneration, signal) =>
      gateway().reconnectDiscordMessagingConnection(connectionId, expectedRevision, expectedGeneration, signal),
    updateTelegramMessagingConfiguration: (
      connectionId,
      expectedRevision,
      expectedGeneration,
      ownerProviderUserId,
      configuration,
      signal
    ) => gateway().updateTelegramMessagingConfiguration(
      connectionId,
      expectedRevision,
      expectedGeneration,
      ownerProviderUserId,
      configuration,
      signal
    ),
    updateDiscordMessagingConfiguration: (
      connectionId,
      expectedRevision,
      expectedGeneration,
      ownerProviderUserId,
      configuration,
      signal
    ) => gateway().updateDiscordMessagingConfiguration(
      connectionId,
      expectedRevision,
      expectedGeneration,
      ownerProviderUserId,
      configuration,
      signal
    ),
    updateDingTalkMessagingConfiguration: (
      connectionId,
      expectedRevision,
      expectedGeneration,
      configuration,
      signal
    ) => gateway().updateDingTalkMessagingConfiguration(
      connectionId,
      expectedRevision,
      expectedGeneration,
      configuration,
      signal
    ),
    updateFeishuMessagingConfiguration: (
      connectionId,
      expectedRevision,
      expectedGeneration,
      configuration,
      signal
    ) => gateway().updateFeishuMessagingConfiguration(
      connectionId,
      expectedRevision,
      expectedGeneration,
      configuration,
      signal
    ),
    updateWeComMessagingConfiguration: (
      connectionId,
      expectedRevision,
      expectedGeneration,
      configuration,
      signal
    ) => gateway().updateWeComMessagingConfiguration(
      connectionId,
      expectedRevision,
      expectedGeneration,
      configuration,
      signal
    ),
    updateSlackMessagingConfiguration: (
      connectionId,
      expectedRevision,
      expectedGeneration,
      ownerProviderUserId,
      configuration,
      signal
    ) => gateway().updateSlackMessagingConfiguration(
      connectionId,
      expectedRevision,
      expectedGeneration,
      ownerProviderUserId,
      configuration,
      signal
    ),
    testMessagingConnection: (connectionId, signal) => gateway().testMessagingConnection(connectionId, signal),
    putMessagingRoute: (draft, signal) => gateway().putMessagingRoute(draft, signal),
    putMessagingChatSettings: (draft, signal) => gateway().putMessagingChatSettings(draft, signal),
    ...remoteHostApi,
    ...mcpApi,
    updatePiSettings: (backendId, patch) => gateway().updatePiSettings(backendId, patch),
    updateBrowserSettings: (browserProviderId, patch) => gateway().updateBrowserSettings(browserProviderId, patch),
    updateVoiceInputServiceSettings: (draft, signal) => gateway().updateVoiceInputServiceSettings(draft, signal),
    showBrowserAutomation: (browserProviderId, targetId) => gateway().showBrowserAutomation(browserProviderId, targetId),
    updateComputerAutomationSettings: (enabled) => gateway().updateComputerAutomationSettings(enabled),
    installComputerAutomation: () => gateway().installComputerAutomation(),
    probeComputerAutomation: (fresh) => gateway().probeComputerAutomation(fresh),
    requestComputerAutomationPermission: async (permission) => catalogGateway().requestComputerAutomationPermission(permission),
    cancelComputerAutomationPermission: async () => catalogGateway().cancelComputerAutomationPermission(),
    openComputerAutomationPermissionSettings: async (permission) => catalogGateway().openComputerAutomationPermissionSettings(permission),
    checkComputerAutomationUpdate: (fresh) => gateway().checkComputerAutomationUpdate(fresh),
    updateComputerAutomationDriver: (joinOnly) => gateway().updateComputerAutomationDriver(joinOnly),
    updateAndroidAutomationSettings: (enabled) => gateway().updateAndroidAutomationSettings(enabled),
    prepareAndroidAdb: () => gateway().prepareAndroidAdb(),
    probeAndroidAutomation: (fresh) => gateway().probeAndroidAutomation(fresh),
    selectAndroidAutomationDevice: (deviceSerial) => gateway().selectAndroidAutomationDevice(deviceSerial),
    setAndroidAdbPath: (serverPath) => gateway().setAndroidAdbPath(serverPath),
    updatePolicy: (patch) => gateway().updatePolicy(patch),
    updateDiagnostics: (patch) => gateway().updateDiagnostics(patch),
    updateMessageSearchSettings: (enabled) => gateway().updateMessageSearchSettings(enabled),
    resetMessageSearchSettings: () => gateway().resetMessageSearchSettings(),
    updateMemorySettings: (patch) => gateway().updateMemorySettings(patch),
    savedMemoryApi: () => {
      const api = gateway().savedMemoryApi?.();
      if (!api) throw new Error("Saved memory is unavailable on this connection.");
      return api;
    },
    restoreMemoryDefaults: () => gateway().restoreMemoryDefaults(),
    resetMemory: (scope, backendId) => gateway().resetMemory(scope, backendId),
    updateVisionBridgeSettings: (patch) => gateway().updateVisionBridgeSettings(patch),
    updatePromptRecommendationSettings: (enabled) => gateway().updatePromptRecommendationSettings(enabled),
    updateAuxiliaryTextSettings,
    updateSubagentModelSettings: (backendId, model, expectedRevision) => gateway().updateSubagentModelSettings(backendId, model, expectedRevision),
    updateSubagentSmartRouting: (backendId, enabled, expectedRevision) => gateway().updateSubagentSmartRouting(backendId, enabled, expectedRevision),
    updateModelFavorites: (change, expectedRevision) => gateway().updateModelFavorites(change, expectedRevision),
    setProviderDisplayOrder: (serverId, revision, entries, appendOnly) => gateway().setProviderDisplayOrder(serverId, revision, entries, appendOnly),
    resetPromptRecommendationSettings: () => gateway().resetPromptRecommendationSettings(),
    updateLanguageToolSettings: (enabled) => gateway().updateLanguageToolSettings(enabled),
    updateToolPolicySettings: (toolProviderId, targetId, patch) => gateway().updateToolPolicySettings(toolProviderId, targetId, patch),
    updateGoalSettings: async (patch) => catalogGateway().updateGoalSettings(patch),
    setClaudeCompactionPreference: async (pct) => catalogGateway().setClaudeCompactionPreference(pct),
    setCodexCompactionPreference: async (original, enabled) => catalogGateway().setCodexCompactionPreference(original, enabled),
    setSharedGlobalSkills: async enabled => catalogGateway().setSharedGlobalSkills(enabled),
    updateAgentResourceSettings: async (patch) => catalogGateway().updateAgentResourceSettings(patch),
    updateCollaborationSettings: (patch) => gateway().updateCollaborationSettings(patch),
    updateGitSafetySettings: (patch) => gateway().updateGitSafetySettings(patch),
    cleanupGitSafetySavepoints: () => gateway().cleanupGitSafetySavepoints(),
    predictNextPrompt,
    setSilentEncryptedRetryEnabled: (enabled) => gateway().setSilentEncryptedRetryEnabled(enabled),
    resetSilentEncryptedRetry: () => gateway().resetSilentEncryptedRetry(),
    setSessionRuntimeFallbackEnabled: (enabled) => gateway().setSessionRuntimeFallbackEnabled(enabled),
    resetSessionRuntimeFallback: () => gateway().resetSessionRuntimeFallback(),
    createDiagnosticsBundle: () => gateway().createDiagnosticsBundle(),
    installResource: async (resourceId) => catalogGateway().installResource(resourceId),
    updateResource: async (resourceId) => catalogGateway().updateResource(resourceId),
    captureBrowserScreenshot: (browserId, pageId, fullPage) => gateway().captureBrowserScreenshot(browserId, pageId, fullPage),
    getArtifactUrl,
    acquireArtifactUrl,
    releaseArtifactUrl,
    downloadArtifact,
    copyArtifactFile,
    openArtifactFile,
    openArtifactFileWithApplication,
    revealArtifactSource
}), [multiDeviceSchedules, portableImportApi, taskCopy, taskDeletion, pairedSsh, setupMigration, setupSshSelection, finishSetupSshHost, linkGatewayGeneration, memoryTidy, catalogGateway, taskGateway, modelPriceApi, openMachineCatalog, openMachineSchedules, skillReadApi, skillMarketReadApi, deviceNameApi, saveProvider, reviewProviderRemoval, reviewProviderUpdate, previewProviderModels, testProviderDraftConnection, testProviderConnection, localProviderImport, getCollaborationDirectory, getMessagingSettings, openHttpLink, openWorkspaceHtml, readWorkspaceHtmlSnapshot, remoteHostApi, newTaskDraftApi, inputApi, mcpApi, terminalApi, readDraftSnapshot, saveDraftIfRevision, readPendingMessageFork, forkMessage, messageEditDrafts, historyRewindReceipts, restoreFirstInputDraft, listWorkspaceChangeSets, previewWorkspaceRewind, executeWorkspaceRewind, readDraft, saveDraft, navigateSessionBranch, copyArtifactFile, openArtifactFile, openArtifactFileWithApplication, revealArtifactSource, voiceApi, downloadArtifact, downloadWorkspaceDirectory, downloadWorkspaceFile, exportSession, exportPortableSession, getArtifactUrl, acquireArtifactUrl, readWorkspaceFile, readWorkspaceSpreadsheetPreview, releaseArtifactUrl, updateAuxiliaryTextSettings, predictNextPrompt, cancelAutomaticConnectionAttempt, connect, disconnect, forgetProfile, gateway, readTaskProviderGroupUsage, logoutConnection, logoutProfile, mutatePreferences, navigate, openMachineSession, openSourcePartnerTask, readRemoteSession, renameRemoteSession, requireRemoteMachineGateway, pinRemoteSession, beginRemoteSessionRemoval, applyRemoteInboxChoice, remoteInboxOperation, pair, probeRuntimeActivity, refreshDiscoveredNodes, refreshMachines, retryManagedOrchestrator, revokeDevice, searchRemoteSessionMessages, setAutomaticConnectionEnabled, setCodeFamily, setCodeSize, setComposerSendShortcut, setLocale, setMachineSelection, setSessionNotificationsEnabled, setTerminalFamily, setTerminalSize, runPluginAppearance, setUiFamily, setUiSize, state, switchMachine, updatePreferences]);
}

function omitRecordKey<T>(record: Readonly<Record<string, T>> | undefined, key: string): Readonly<Record<string, T>> | undefined {
  if (record === undefined || !Object.hasOwn(record, key)) return record;
  const next = { ...record };
  delete next[key];
  return next;
}

function upsertMachineCache(caches: readonly MachineCacheView[], cache: MachineCacheView): readonly MachineCacheView[] {
  if (!machineCacheCanReplace(caches.find(candidate => candidate.profileId === cache.profileId), cache)) return caches;
  return [...caches.filter((candidate) => candidate.profileId !== cache.profileId), cache];
}

interface MachineCacheAuthority {
  readonly profileKey: string;
  readonly revoked: boolean;
}

export interface RemoteSessionMessageSearchProject {
  readonly profileKey: string;
  readonly projectId: string;
}

export interface RemoteSessionMessageSearchOptions extends SessionMessageSearchCollectionOptions {
  readonly projects?: readonly RemoteSessionMessageSearchProject[] | "pinned";
}

const REMOTE_SEARCH_ID_SEPARATOR = "\u0000";

/** Qualifies an opaque node-local filter id before federated routing. */
export function qualifiedRemoteSearchFilterId(profileId: string, value: string): string {
  if (profileId.trim() === "" || value.trim() === "" || profileId.includes(REMOTE_SEARCH_ID_SEPARATOR) || value.includes(REMOTE_SEARCH_ID_SEPARATOR)) {
    throw new Error("A remote search filter requires a bounded profile and node-local id.");
  }
  return `${profileId}${REMOTE_SEARCH_ID_SEPARATOR}${value}`;
}

/**
 * Projects only filter identities explicitly qualified for one trusted profile.
 * Bare opaque ids fail closed because equal ids on two nodes need not identify
 * the same target, backend, or session.
 */
export function remoteSessionMessageSearchOptionsForProfile(
  profileId: string,
  options: SessionMessageSearchCollectionOptions,
  profileKey?: string
): SessionMessageSearchCollectionOptions | undefined {
  let scope: SessionMessageSearchCollectionOptions["scope"] = { kind: "owner" };
  if (options.scope !== undefined && options.scope.kind !== "owner") {
    const value = remoteSearchFilterValueForProfile(
      profileId,
      options.scope.kind === "session" ? options.scope.sessionId : options.scope.targetId
    );
    if (value === undefined) return undefined;
    scope = options.scope.kind === "session" ? { kind: "session", sessionId: value } : { kind: "target", targetId: value };
  }
  const targetIds = remoteSearchFilterValuesForProfile(profileId, options.filters?.targetIds);
  const sessionIds = remoteSearchFilterValuesForProfile(profileId, options.filters?.sessionIds);
  const backendIds = remoteSearchFilterValuesForProfile(profileId, options.filters?.backendIds);
  if (targetIds === false || sessionIds === false || backendIds === false) return undefined;
  const filters = options.filters;
  let taskSource = filters?.taskSource;
  if (typeof taskSource === "object") {
    if (!profileKey) return undefined;
    const sources = "installations" in taskSource ? taskSource.installations : [taskSource];
    const installations = sources.filter(item => item.profileKey === profileKey).map(({ installationId }) => ({ installationId }));
    if (!installations.length) return undefined;
    taskSource = installations.length === 1 ? installations[0]! : { installations };
  }
  return {
    ...options,
    scope,
    ...(filters === undefined ? {} : {
      filters: {
        ...(taskSource === undefined ? {} : { taskSource }),
        ...(targetIds === undefined ? {} : { targetIds }),
        ...(sessionIds === undefined ? {} : { sessionIds }),
        ...(backendIds === undefined ? {} : { backendIds }),
        ...(filters.sessionStatus === undefined ? {} : { sessionStatus: filters.sessionStatus }),
        ...(filters.sessionActivityFrom === undefined ? {} : { sessionActivityFrom: filters.sessionActivityFrom }),
        ...(filters.messageCreatedFrom === undefined ? {} : { messageCreatedFrom: filters.messageCreatedFrom }),
        ...(filters.messageCreatedBefore === undefined ? {} : { messageCreatedBefore: filters.messageCreatedBefore })
      }
    })
  };
}

function remoteSearchFilterValuesForProfile(
  profileId: string,
  values: readonly string[] | undefined
): readonly string[] | undefined | false {
  if (values === undefined) return undefined;
  if (values.length === 0) return false;
  const projected: string[] = [];
  for (const value of values) {
    const separator = value.indexOf(REMOTE_SEARCH_ID_SEPARATOR);
    if (separator <= 0 || value.indexOf(REMOTE_SEARCH_ID_SEPARATOR, separator + 1) >= 0) return false;
    if (value.slice(0, separator) !== profileId) continue;
    const localId = value.slice(separator + 1);
    if (localId.trim() === "") return false;
    if (!projected.includes(localId)) projected.push(localId);
  }
  return projected.length === 0 ? false : projected;
}

function remoteSearchFilterValueForProfile(profileId: string, value: string): string | undefined {
  const values = remoteSearchFilterValuesForProfile(profileId, [value]);
  return values === false || values === undefined ? undefined : values[0];
}

function throwIfRemoteSearchAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw signal.reason ?? new DOMException("Search cancelled", "AbortError");
}

function offlineConnectionFailure(error: unknown): boolean {
  return entryTransportUnavailable(error) || error instanceof GatewayError && error.offline || isBrowserFetchFailure(error);
}

class MachineIdentityError extends Error {}
class MachineAccessDeniedError extends Error {}
class MachineSnapshotRetiredError extends Error {}

export function machineRetryDelayMs(profileId: string, failures: number): number {
  const base = Math.min(120_000, 2_000 * (2 ** Math.min(6, Math.max(0, failures - 1))));
  let hash = 0;
  for (const character of profileId) hash = ((hash * 31) + character.charCodeAt(0)) >>> 0;
  const jitter = 0.85 + (hash % 31) / 100;
  return Math.min(120_000, Math.round(base * jitter));
}

/**
 * An explicit logout is the only path allowed to retire Desktop-managed local
 * authority. Server revocation must finish before Desktop metadata or the
 * local credential is removed; any failure leaves recovery fail-closed.
 */
export async function logoutConnectionProfile(options: {
  readonly profile: ConnectionProfile;
  readonly logoutConnection: (connectionId: string) => Promise<void>;
  readonly completeManagedLogout: () => Promise<void>;
  readonly deleteProfile: () => Promise<void>;
}): Promise<void> {
  try {
    await options.logoutConnection(options.profile.id);
  } catch (error) {
    // Revoking the calling Connection can close its transport before the
    // operation response arrives. Only managed local logout has a second,
    // stronger proof in Desktop; ordinary remote failures remain final.
    if (options.profile.managedLocal !== true) throw error;
  }
  if (options.profile.managedLocal === true) await options.completeManagedLogout();
  await options.deleteProfile();
}

export function shouldDeleteInvalidatedConnectionCredential(profile: ConnectionProfile): boolean {
  return profile.managedLocal !== true;
}

/**
 * Custom instructions are creation-time input. Attaching an existing native
 * session must never retrofit the current owner's instructions onto it.
 */
export function sessionDraftWithPersonalization(draft: NewSessionDraft, prompt: string): NewSessionDraft {
  const clean = { ...draft } as NewSessionDraft & { appendSystemPrompt?: string };
  delete clean.appendSystemPrompt;
  if (draft.nativeStart.kind === "fresh" && prompt.length > 0) clean.appendSystemPrompt = prompt;
  return clean;
}

export interface OpenHttpLinkDependencies {
  readonly assertCurrent: () => void;
  readonly url: string;
  readonly preference: LinkOpenPreference;
  readonly browsers: readonly BrowserView[];
  readonly sessionId?: string;
  readonly openPage: (browserId: string, sessionId: string, url: string) => Promise<string>;
  readonly showBrowser: (browserId: string, pageId: string, sessionId: string) => Promise<void> | void;
  readonly openExternal: (url: string) => Promise<void>;
}

function browserPresentationTarget(snapshot: AppSnapshot, browserId: string): BrowserSettingsView["automationTarget"] {
  const settings = snapshot.settings.browsers.find((candidate) => candidate.browserProviderId === browserId);
  if (settings === undefined) throw new Error("The Browser presentation target is unavailable.");
  return settings.automationTarget;
}

export function resolveLinkOpenPreference(
  configured: Pick<UiPreferences, "webLinkOpenPreference" | "localLinkOpenPreference">,
  url: string,
  options?: { readonly forceExternal?: boolean; readonly forceSidebar?: boolean }
): LinkOpenPreference {
  if (options?.forceExternal === true) return "external";
  if (options?.forceSidebar === true) return "sidebar";
  const parsed = new URL(safeHttpUrl(url));
  return isLoopbackHostname(parsed.hostname) ? configured.localLinkOpenPreference : configured.webLinkOpenPreference;
}

/**
 * Uses Joko's governed Browser Provider as the in-product destination. Every
 * sidebar open creates a new page; an unavailable or fenced Provider remains a
 * visible error and never changes the user's chosen destination.
 */
export async function openHttpLinkWithPreference(dependencies: OpenHttpLinkDependencies): Promise<void> {
  dependencies.assertCurrent();
  const url = safeHttpUrl(dependencies.url);
  if (dependencies.preference === "external") {
    await dependencies.openExternal(url);
    return;
  }

  const browser = dependencies.browsers.find((candidate) => candidate.state === "ready");
  if (browser === undefined) throw new Error("The sidebar Browser is unavailable.");
  if (dependencies.sessionId === undefined || dependencies.sessionId.trim() === "") {
    throw new Error("A Session is required to open a sidebar Browser page.");
  }
  const pageId = await dependencies.openPage(browser.id, dependencies.sessionId, url);
  dependencies.assertCurrent();
  await dependencies.showBrowser(browser.id, pageId, dependencies.sessionId);
}

async function openExternalHttpUrl(url: string, ownerDocument: Document): Promise<void> {
  const ownerWindow = ownerDocument.defaultView;
  if (ownerWindow === null) throw new Error("The initiating window is no longer available.");
  const desktop = ownerWindow.jokoDesktop;
  if (desktop !== undefined) {
    await desktop.openExternal(url);
    return;
  }
  const opened = ownerWindow.open(url, "_blank", "noopener,noreferrer");
  if (opened !== null) opened.opener = null;
}

function safeHttpUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Link URL is invalid.");
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username.length > 0 || url.password.length > 0) {
    throw new Error("Only credential-free HTTP(S) links can be opened.");
  }
  return url.href;
}

export interface DesktopManagedRuntimeProbeDependencies {
  readonly getManagedStatus: () => Promise<JokoDesktopManagedOrchestratorStatus | undefined>;
  readonly probeOrigin: (origin: string) => Promise<{ readonly serverId: string }>;
  readonly readAuthKey: (profile: ConnectionProfile) => Promise<string | undefined>;
  readonly probeRuntime: (origin: string, authKey: string) => Promise<boolean>;
}

export async function probeDesktopManagedRuntimeActivity(
  dependencies: DesktopManagedRuntimeProbeDependencies
): Promise<boolean> {
  const initial = await dependencies.getManagedStatus();
  if (initial?.state === "disabled") return false;
  if (initial?.state !== "ready") throw new Error("The local Joko service runtime state is unavailable.");

  const profile = managedConnectionProfile(initial.connection, []);
  const identity = await dependencies.probeOrigin(profile.origin);
  if (identity.serverId !== profile.serverId) {
    throw new Error("The local Joko service identity changed before the runtime probe.");
  }
  await assertManagedProbeConnectionUnchanged(initial.connection, dependencies.getManagedStatus);

  let authKey = await dependencies.readAuthKey(profile);
  if (authKey === undefined || authKey.length === 0) {
    throw new Error("The local Joko service credential is unavailable.");
  }
  try {
    // Recheck after credential retrieval so a lifecycle handoff cannot send
    // the old bearer to a connection that Desktop no longer owns.
    await assertManagedProbeConnectionUnchanged(initial.connection, dependencies.getManagedStatus);
    const blocksShutdown = await dependencies.probeRuntime(profile.origin, authKey);
    // Discard even a successful answer when the owned runtime changed while
    // the RPC was in flight; only a stable owner probe can prove safety.
    await assertManagedProbeConnectionUnchanged(initial.connection, dependencies.getManagedStatus);
    return blocksShutdown;
  } finally {
    authKey = undefined;
  }
}

async function assertManagedProbeConnectionUnchanged(
  expected: JokoDesktopManagedOrchestratorConnection,
  getManagedStatus: () => Promise<JokoDesktopManagedOrchestratorStatus | undefined>
): Promise<void> {
  const current = await getManagedStatus();
  if (current?.state !== "ready" || !sameManagedOrchestratorConnection(current.connection, expected)) {
    throw new Error("The local Joko service changed during the runtime probe.");
  }
}

function sameManagedOrchestratorConnection(
  left: JokoDesktopManagedOrchestratorConnection,
  right: JokoDesktopManagedOrchestratorConnection
): boolean {
  return left.profileId === right.profileId
    && left.deviceId === right.deviceId
    && left.serverId === right.serverId
    && left.name === right.name
    && left.origin === right.origin && left.endpointPublicKey === right.endpointPublicKey;
}

export function managedConnectionProfile(
  value: JokoDesktopManagedOrchestratorConnection,
  persistedProfiles: readonly ConnectionProfile[]
): ConnectionProfile {
  if (!/^[a-zA-Z0-9_-]{1,128}$/u.test(value.profileId)) throw new Error("Desktop returned an invalid local Joko connection profile.");
  if (value.deviceId.trim() === "" || value.deviceId.length > 128 || value.serverId.trim() === "" || value.serverId.length > 128) {
    throw new Error("Desktop returned an invalid local Joko service identity.");
  }
  const origin = normalizeOrchestratorOrigin(value.origin);
  if (!isLoopbackHostname(new URL(origin).hostname)) throw new Error("The local Joko service must use a loopback origin.");
  const previous = persistedProfiles.find((profile) => profile.id === value.profileId);
  return {
    id: value.profileId,
    deviceId: value.deviceId,
    serverId: value.serverId,
    name: value.name.trim().slice(0, 256) || "Local Joko",
    origin,
    managedLocal: true,
    ...(value.endpointPublicKey === undefined ? {} : { endpointPublicKey: value.endpointPublicKey }),
    ...(previous?.lastConnectedAt === undefined ? {} : { lastConnectedAt: previous.lastConnectedAt })
  };
}

export function automaticConnectionTargetForProfile(profile: ConnectionProfile): AutomaticConnectionTarget {
  return profile.managedLocal === true
    ? { kind: "managedLocal" }
    : { kind: "profile", profileId: profile.id };
}

export async function automaticConnectionPersistenceAvailable(): Promise<boolean> {
  const desktop = typeof window === "undefined" ? undefined : window.jokoDesktop;
  if (desktop === undefined) return persistentWebSecretEncryptionAvailable();
  try {
    return (await desktop.appInfo.get()).persistentCredentialStorage === true;
  } catch {
    return false;
  }
}

export function automaticConnectionProfile(
  target: AutomaticConnectionTarget | undefined,
  profiles: readonly ConnectionProfile[],
  managedStatus: JokoDesktopManagedOrchestratorStatus | undefined
): ConnectionProfile | undefined {
  if (target?.kind === "profile") {
    return profiles.find((profile) => profile.managedLocal !== true && profile.id === target.profileId);
  }
  if (target?.kind !== "managedLocal" || managedStatus?.state !== "ready") return undefined;
  return profiles.find((profile) => profile.managedLocal === true && profile.id === managedStatus.connection.profileId);
}

export function automaticConnectionTargetMatchesProfile(
  target: AutomaticConnectionTarget | undefined,
  profileId: string,
  profiles: readonly ConnectionProfile[]
): boolean {
  if (target?.kind === "profile") return target.profileId === profileId;
  return target?.kind === "managedLocal" && profiles.some((profile) => profile.id === profileId && profile.managedLocal === true);
}

export function automaticConnectionTargetMatchesDevice(
  target: AutomaticConnectionTarget | undefined,
  deviceId: string,
  profiles: readonly ConnectionProfile[]
): boolean {
  if (target?.kind === "profile") {
    return profiles.some((profile) => profile.id === target.profileId && profile.managedLocal !== true && profile.deviceId === deviceId);
  }
  return target?.kind === "managedLocal"
    && profiles.some((profile) => profile.managedLocal === true && profile.deviceId === deviceId);
}

export function profilesWithManagedConnection(
  profiles: readonly ConnectionProfile[],
  managedProfile: ConnectionProfile
): readonly ConnectionProfile[] {
  return [
    ...profiles.filter((profile) => profile.managedLocal !== true && profile.id !== managedProfile.id),
    managedProfile
  ];
}

export function pendingManagedAutomaticConnectionEligible(
  pending: boolean,
  connectionState: GatewayConnectionState,
  selectedProfile: ConnectionProfile | undefined
): boolean {
  return pending
    && connectionState === "disconnected"
    && (selectedProfile === undefined || selectedProfile.managedLocal === true);
}

export function automaticConnectionCommitCurrent(input: {
  readonly expectedGatewayGeneration: number;
  readonly currentGatewayGeneration: number;
  readonly expectedPreferenceIntent: number;
  readonly currentPreferenceIntent: number;
  readonly expectedProfileId: string;
  readonly activeProfileId: string | undefined;
  readonly connectionState: GatewayConnectionState;
}): boolean {
  return input.currentGatewayGeneration === input.expectedGatewayGeneration
    && input.currentPreferenceIntent === input.expectedPreferenceIntent
    && input.activeProfileId === input.expectedProfileId
    && input.connectionState === "connected";
}

export function managedOrchestratorStatusAfterExplicitPairing(
  adoption: JokoDesktopManagedOrchestratorStatus | undefined,
  profile: ConnectionProfile
): Extract<JokoDesktopManagedOrchestratorStatus, { readonly state: "ready" }> | undefined {
  return adoption?.state === "ready" &&
    adoption.connection.profileId !== profile.id && adoption.connection.deviceId === profile.deviceId &&
    adoption.connection.serverId === profile.serverId
    ? adoption
    : undefined;
}

async function readDesktopManagedOrchestratorStatus(): Promise<JokoDesktopManagedOrchestratorStatus | undefined> {
  const api = window.jokoDesktop?.managedOrchestrator;
  if (api === undefined) return undefined;
  try {
    return await api.getStatus();
  } catch {
    return { state: "retryableError", reason: "startFailed" };
  }
}

async function reconcileManagedConnection(
  local: LocalState,
  connection: JokoDesktopManagedOrchestratorConnection
): Promise<{ readonly profile: ConnectionProfile; readonly profiles: readonly ConnectionProfile[] }> {
  const persistedProfiles = await local.listProfiles();
  const profile = managedConnectionProfile(connection, persistedProfiles);
  const stale = persistedProfiles.filter((candidate) => candidate.managedLocal === true && candidate.id !== profile.id);
  await Promise.all(stale.map((candidate) => local.deleteProfile(candidate.id)));
  return {
    profile,
    profiles: [
      ...persistedProfiles.filter((candidate) => candidate.managedLocal !== true && candidate.id !== profile.id),
      profile
    ]
  };
}

async function tryAdoptRecoveredManagedConnection(
  profile: ConnectionProfile
): Promise<JokoDesktopManagedOrchestratorStatus | undefined> {
  const api = window.jokoDesktop?.managedOrchestrator;
  if (api === undefined) return undefined;
  let hostname: string;
  try {
    hostname = new URL(profile.origin).hostname;
  } catch {
    return undefined;
  }
  if (!isLoopbackHostname(hostname)) return undefined;
  try {
    const status = await api.getStatus();
    if (status.state !== "recoveryRequired") return undefined;
    return await api.adoptConnection({
      profileId: profile.id,
      deviceId: profile.deviceId,
      serverId: profile.serverId,
      name: "Local Joko",
      origin: profile.origin,
      endpointPublicKey: profile.endpointPublicKey
    });
  } catch {
    // Pairing itself remains a valid normal Connection. A failed adoption must
    // not mutate managed metadata or turn that explicit owner action into a
    // silent bootstrap attempt.
    return undefined;
  }
}

function managedRecoveryStatus(
  reason: Extract<JokoDesktopManagedOrchestratorStatus, { readonly state: "recoveryRequired" }>["reason"]
): Extract<JokoDesktopManagedOrchestratorStatus, { readonly state: "recoveryRequired" }> {
  return { state: "recoveryRequired", reason };
}

async function collectDiscoveredOrchestratorNodes(signal: AbortSignal): Promise<readonly DiscoveredOrchestratorView[]> {
  const desktopScan = window.jokoDesktop?.discovery.scan();
  const rootSources = new Map<string, DiscoveredOrchestratorView["source"]>();
  const addRoot = (value: string, source: DiscoveredOrchestratorView["source"]): void => {
    try {
      rootSources.set(normalizeOrchestratorOrigin(value), source);
    } catch {
      // Discovery input is untrusted bootstrap metadata.
    }
  };
  if (["http:", "https:"].includes(window.location.protocol)) addRoot(window.location.origin, "current");
  const desktopAvailable = desktopScan !== undefined;
  if (desktopAvailable || ["localhost", "127.0.0.1", "::1"].includes(window.location.hostname)) {
    addRoot("http://127.0.0.1:4318", "current");
    addRoot("http://localhost:4318", "current");
  }
  if (desktopScan !== undefined) {
    const advertised = await desktopScan.catch(() => [] as readonly JokoDesktopDiscoveredNode[]);
    for (const node of advertised.slice(0, 64)) addRoot(node.origin, "desktop");
  }
  if (signal.aborted) return [];
  const roots = [...rootSources.entries()].slice(0, 64);
  const attempts = await Promise.allSettled(roots.map(async ([origin, source]) => {
    const timeout = AbortSignal.timeout(2_000);
    const nodes = await discoverOrchestratorNodesAt(origin, AbortSignal.any([signal, timeout]));
    return nodes.map((node) => node.origin === origin ? { ...node, source } : node);
  }));
  if (signal.aborted) return [];
  const merged = attempts.flatMap((attempt) => attempt.status === "fulfilled" ? attempt.value : []);
  const byOrigin = new Map<string, DiscoveredOrchestratorView>();
  for (const node of merged) {
    const previous = byOrigin.get(node.origin);
    if (previous === undefined || node.lastSeenAt > previous.lastSeenAt || node.source === "current") byOrigin.set(node.origin, node);
  }
  return [...byOrigin.values()].sort((left, right) => {
    if (left.transport !== right.transport) return left.transport === "https" ? -1 : right.transport === "https" ? 1 : 0;
    return left.name.localeCompare(right.name) || left.origin.localeCompare(right.origin);
  });
}

const MAXIMUM_REMEMBERED_EXTENSION_UI_EFFECTS = 4_096;

export function rememberExtensionUiEffect(seen: Map<string, true>, scopedEventId: string): boolean {
  if (seen.has(scopedEventId)) return false;
  seen.set(scopedEventId, true);
  while (seen.size > MAXIMUM_REMEMBERED_EXTENSION_UI_EFFECTS) {
    const oldest = seen.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    seen.delete(oldest);
  }
  return true;
}

export function clearTransientExtensionUiState(current: ControllerState): ControllerState {
  return {
    ...current,
    editorTextUpdate: undefined,
    rejectedFirstInputRecovery: undefined,
    extensionNotifications: []
  };
}

export function extensionUiRouteSessionId(route: AppRoute): string | undefined {
  return route.kind === "session" || route.kind === "files" ? route.sessionId : undefined;
}

export function extensionOsNotificationTitle(kind: ExtensionNotificationKind): string {
  return kind === "error" ? "Joko · Error" : kind === "warning" ? "Joko · Warning" : "Joko";
}

export function applyExtensionUiEffect(
  effect: ExtensionUiEffect,
  local: LocalState | undefined,
  setState: (update: (current: ControllerState) => ControllerState) => void,
  options: {
    readonly serverId?: string;
    readonly profileId?: string;
    readonly activeSessionId?: string;
    readonly draftSurface?: () => Promise<import("./local-state.js").SessionDraftSurface>;
    readonly isCurrent?: () => boolean;
    readonly isLatestEditorEffect?: () => boolean;
  } = {}
): void {
  const isCurrent = options.isCurrent ?? (() => true);
  if (!isCurrent()) return;
  if (effect.kind === "notification") {
    setState((current) => isCurrent() ? ({
      ...current,
      extensionNotifications: [
        ...current.extensionNotifications.filter((notification) => notification.eventId !== effect.eventId),
        { eventId: effect.eventId, sessionId: effect.sessionId, text: effect.text, kind: effect.notificationKind }
      ].slice(-3)
    }) : current);
    window.setTimeout(() => {
      if (!isCurrent()) return;
      setState((current) => isCurrent() ? ({
        ...current,
        extensionNotifications: current.extensionNotifications.filter((notification) => notification.eventId !== effect.eventId)
      }) : current);
    }, 10_000);
    if (typeof Notification !== "undefined" && Notification.permission === "granted") {
      new Notification(extensionOsNotificationTitle(effect.notificationKind), {
        body: effect.text,
        tag: effect.eventId
      });
    }
    return;
  }
  if (effect.kind === "title") {
    if (options.activeSessionId !== effect.sessionId) return;
    document.title = effect.text.trim().length === 0 ? "Joko" : `${effect.text.trim()} · Joko`;
    return;
  }
  setState((current) => isCurrent() ? ({
    ...current,
    editorTextUpdate: {
      eventId: effect.eventId,
      sessionId: effect.sessionId,
      text: effect.text
    }
  }) : current);
  if (local !== undefined && options.serverId !== undefined && options.profileId !== undefined) {
    const serverId = options.serverId;
    const profileId = options.profileId;
    void (async () => {
      const surface = await options.draftSurface?.() ?? "application";
      if (!isCurrent() || options.isLatestEditorEffect?.() === false) return;
      const draft = await local.readDraft(serverId, profileId, effect.sessionId, surface);
      if (!isCurrent() || options.isLatestEditorEffect?.() === false) return undefined;
      return local.saveDraft(serverId, profileId, effect.sessionId, composerDraftWithEditorText(effect.text, draft), surface);
    })()
      .catch(() => {
        if (!isCurrent() || options.isLatestEditorEffect?.() === false) return;
        const suffix = ":editor-draft-persistence-error";
        applyExtensionUiEffect({
          eventId: `${effect.eventId.slice(0, 512 - suffix.length)}${suffix}`,
          sessionId: effect.sessionId,
          kind: "notification",
          notificationKind: "error",
          text: "The editor text was updated but could not be saved. Copy it before leaving this task."
        }, undefined, setState, { isCurrent });
      });
  }
}

export function composerDraftWithEditorText(text: string, draft: ComposerDraft | undefined): ComposerDraft {
  const editorDocument = draft?.editorDocument === undefined
    ? undefined
    : appendTextToComposerDocument(composerDocumentKeepingQuotes(draft.editorDocument), text);
  return {
    text,
    attachments: draft?.attachments ?? [],
    ...(draft?.browserComments === undefined ? {} : { browserComments: draft.browserComments }),
    mentions: draft?.mentions.filter((mention) => mention.kind === "message") ?? [],
    ...(editorDocument === undefined ? {} : { editorDocument }),
    deliveryMode: draft?.deliveryMode ?? "prompt",
    ...(draft?.extraDirectoryIds === undefined ? {} : { extraDirectoryIds: draft.extraDirectoryIds })
  };
}

export function newSessionDraftScope(profile: ConnectionProfile): string {
  return `${profile.serverId}\u0000${profile.id}`;
}

function verifiedPartnerWindowSession(owner: JokoDesktopPartnerWindowOwner | undefined, profile: ConnectionProfile | undefined, route: AppRoute): string | undefined {
  return owner?.kind === "private" && partnerWindowMatchesProfile(owner, profile)
    && route.kind === "session" && route.profileId === owner.profileId && route.partnerId === owner.conversationId ? route.sessionId : undefined;
}

function routeFromLocation(): AppRoute {
  return routeFromHash(window.location.hash);
}

export function routeFromHash(hash: string): AppRoute {
  const files = parseWorkspaceFilesHash(hash);
  if (files !== undefined) return { kind: "files", ...files };
  const normalized = hash.replace(/^#\/?/, "");
  const queryIndex = normalized.indexOf("?");
  const path = queryIndex < 0 ? normalized : normalized.slice(0, queryIndex);
  const query = new URLSearchParams(queryIndex < 0 ? "" : normalized.slice(queryIndex + 1));
  const parts = path.split("/").filter(Boolean).map(decodeHashComponent);
  if (parts[0] === "shared-tasks" && parts.length === 2 && parts[1] && query.get("profile")) {
    return { kind: "sharedTask", joinId: parts[1], profileId: query.get("profile")! };
  }
  if (parts[0] === "schedules") {
    const scheduleId = query.get("focus")?.trim();
    const profileId = query.get("profile"), serverId = query.get("server");
    const focus = scheduleId ? { scheduleId } : {};
    if (profileId === null && serverId === null) return { kind: "schedules", ...focus };
    if ([profileId, serverId].every(value => value !== null && value.length > 0 && value.length <= 256
      && value === value.trim() && !/[\u0000-\u001f\u007f]/u.test(value))
      && query.getAll("profile").length === 1 && query.getAll("server").length === 1) {
      return { kind: "schedules", ...focus, profileId: profileId!, serverId: serverId! };
    }
    return { kind: "session" };
  }
  if (parts[0] === "projects") return { kind: "projects", ...(parts[1] === undefined ? {} : { projectId: parts[1] }) };
  if (parts[0] === "partners" && parts[1] === "groups" && parts[2]) return { kind: "partners", groupId: parts[2],
    ...(query.get("settings") === "1" && { groupSettings: true }) };
  if (parts[0] === "partners") return { kind: "partners", ...(parts[1] === undefined ? {} : { partnerId: parts[1] }),
    ...(query.get("profile") ? { profileId: query.get("profile")! } : {}), ...(query.get("prepare") === "1" ? { preparation: true } : {}) };
  if (parts[0] === "tools") {
    const profile = query.get("profile");
    const profileId = profile && profile.length <= 256 && profile === profile.trim() && !/[\u0000-\u001f\u007f]/u.test(profile)
      ? profile : undefined;
    const extensionId = query.get("extension")?.trim();
    const recommendationNonce = routeRecommendationNonce(query);
    if (extensionId !== undefined && /^extension_[a-f0-9]{32}$/u.test(extensionId)) return {
      kind: "tools", extensionId, ...(profileId === undefined ? {} : { profileId }),
      ...(recommendationNonce === undefined ? {} : { recommendationNonce })
    };
    const tab = query.get("tab");
    return {
      kind: "tools",
      ...(profileId === undefined ? {} : { profileId }),
      ...(tab !== null && tab !== "browser" && (TOOLS_TABS as readonly string[]).includes(tab) ? { tab: tab as ToolsTab } : {})
    };
  }
  if (parts[0] === "extensions" && parts[1] !== undefined && /^extension_[a-f0-9]{32}$/u.test(parts[1])) {
    const profileId = query.get("profile"), serverId = query.get("server");
    if (profileId === null && serverId === null) return { kind: "extensionMainView", extensionId: parts[1] };
    if ([profileId, serverId].every(value => value !== null && value.length > 0 && value.length <= 256
      && value === value.trim() && !/[\u0000-\u001f\u007f]/u.test(value))
      && query.getAll("profile").length === 1 && query.getAll("server").length === 1) {
      return { kind: "extensionMainView", extensionId: parts[1], profileId: profileId!, serverId: serverId! };
    }
    return { kind: "session" };
  }
  if (parts[0] === "settings") return { kind: "settings" };
  if (parts[0] === "task-inbox") return { kind: "taskInbox" };
  if (parts[0] === "issues") return { kind: "productFeedback", sessionId: query.get("task") || undefined };
  if (parts[0] === "tasks" && parts[1] === "new") {
    if (query.has("contacts")) {
      const profileId = query.get("contacts"), serverId = query.get("server");
      if ([profileId, serverId].every(value => value !== null && value.length > 0 && value.length <= 256
        && value === value.trim() && !/[\u0000-\u001f\u007f]/u.test(value))
        && query.getAll("contacts").length === 1 && query.getAll("server").length === 1) {
        return { kind: "newSession", contactsDraft: { profileId: profileId!, serverId: serverId! } };
      }
      return { kind: "settings" };
    }
    const targetId = query.get("target")?.trim();
    const dialogueBackendId = query.get("dialogue")?.trim();
    const recommendationNonce = routeRecommendationNonce(query);
    return {
      kind: "newSession",
      ...(recommendationNonce === undefined ? {} : { recommendationNonce }),
      ...(targetId === undefined || targetId === "" ? {} : { targetId }),
      ...(targetId !== undefined && targetId !== "" || dialogueBackendId === undefined || dialogueBackendId === "" ? {} : { dialogueBackendId })
    };
  }
  if (parts[0] !== "tasks") return { kind: "session" };
  const messageId = query.get("message")?.trim();
  const messageEventId = query.get("event")?.trim();
  const profileId = query.get("profile")?.trim();
  const servers = query.getAll("server");
  if (servers.length > 1 || servers.some(value => value.length < 1 || value.length > 256 || value.trim() !== value
    || /[\u0000-\u001f\u007f]/u.test(value))) return { kind: "session" };
  const serverId = servers[0];
  const partnerId = query.get("partner")?.trim();
  if (parts[1] === undefined) {
    return {
      kind: "session",
      ...(profileId === undefined || profileId === "" ? {} : { profileId }),
      ...(serverId === undefined ? {} : { serverId })
    };
  }
  const backgroundExtensions = query.getAll("backgroundExtension");
  const backgroundExtensionId = backgroundExtensions.length === 1 && /^extension_[a-f0-9]{32}$/u.test(backgroundExtensions[0]!)
    && profileId && !partnerId ? backgroundExtensions[0] : undefined;
  return {
    kind: "session",
    sessionId: parts[1],
    ...(partnerId === undefined || partnerId === "" ? {} : { partnerId }),
    ...(profileId === undefined || profileId === "" ? {} : { profileId }),
    ...(serverId === undefined ? {} : { serverId }),
    ...(messageId === undefined || messageId === "" ? {} : { messageId }),
    ...(messageEventId === undefined || messageEventId === "" ? {} : { messageEventId }),
    ...(backgroundExtensionId === undefined ? {} : { backgroundExtensionId })
  };
}

export function sessionRouteHash(route: Extract<AppRoute, { readonly kind: "session" }>): string {
  const query = new URLSearchParams();
  if (route.messageEventId !== undefined) query.set("event", route.messageEventId);
  if (route.messageId !== undefined) query.set("message", route.messageId);
  if (route.profileId !== undefined) query.set("profile", route.profileId);
  if (route.serverId !== undefined) query.set("server", route.serverId);
  if (route.partnerId !== undefined) query.set("partner", route.partnerId);
  if (route.backgroundExtensionId !== undefined) query.set("backgroundExtension", route.backgroundExtensionId);
  const suffix = query.size === 0 ? "" : `?${query.toString()}`;
  if (route.sessionId === undefined) return `#/tasks/${suffix}`;
  return `#/tasks/${encodeURIComponent(route.sessionId)}${suffix}`;
}

function routeRecommendationNonce(query: URLSearchParams): string | undefined {
  const values = query.getAll("recommendation");
  return values.length === 1 && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(values[0]!)
    ? values[0] : undefined;
}

export function appRouteHash(route: AppRoute): string {
  if (route.kind === "sharedTask") return `#/shared-tasks/${encodeURIComponent(route.joinId)}?profile=${encodeURIComponent(route.profileId)}`;
  if (route.kind === "session") return sessionRouteHash(route);
  if (route.kind === "files") return workspaceFilesHash(route);
  if (route.kind === "newSession") {
    if (route.contactsDraft !== undefined) {
      const query = new URLSearchParams({ contacts: route.contactsDraft.profileId, server: route.contactsDraft.serverId });
      return `#/tasks/new?${query.toString()}`;
    }
    const query = new URLSearchParams();
    if (route.targetId !== undefined) query.set("target", route.targetId);
    else if (route.dialogueBackendId !== undefined) query.set("dialogue", route.dialogueBackendId);
    if (route.recommendationNonce !== undefined) query.set("recommendation", route.recommendationNonce);
    return `#/tasks/new${query.size === 0 ? "" : `?${query.toString()}`}`;
  }
  if (route.kind === "projects") return route.projectId === undefined ? "#/projects" : `#/projects/${encodeURIComponent(route.projectId)}`;
  if (route.kind === "taskInbox") return "#/task-inbox";
  if (route.kind === "productFeedback") return route.sessionId ? `#/issues?task=${encodeURIComponent(route.sessionId)}` : "#/issues";
  if (route.kind === "partners") {
    if (route.groupId) return `#/partners/groups/${encodeURIComponent(route.groupId)}${route.groupSettings ? "?settings=1" : ""}`;
    const query = new URLSearchParams();
    if (route.profileId !== undefined) query.set("profile", route.profileId);
    if (route.preparation) query.set("prepare", "1");
    return `${route.partnerId === undefined ? "#/partners" : `#/partners/${encodeURIComponent(route.partnerId)}`}${query.size === 0 ? "" : `?${query.toString()}`}`;
  }
  if (route.kind === "schedules") {
    const query = new URLSearchParams();
    if (route.scheduleId !== undefined) query.set("focus", route.scheduleId);
    if (route.profileId !== undefined) query.set("profile", route.profileId);
    if (route.serverId !== undefined) query.set("server", route.serverId);
    return `#/schedules${query.size === 0 ? "" : `?${query.toString()}`}`;
  }
  if (route.kind === "tools") {
    const query = new URLSearchParams();
    if (route.extensionId !== undefined) query.set("extension", route.extensionId);
    else if (route.tab !== undefined && route.tab !== "browser") query.set("tab", route.tab);
    if (route.extensionId !== undefined && route.recommendationNonce !== undefined) query.set("recommendation", route.recommendationNonce);
    if (route.profileId !== undefined) query.set("profile", route.profileId);
    return `#/tools${query.size === 0 ? "" : `?${query.toString()}`}`;
  }
  if (route.kind === "extensionMainView") {
    const query = new URLSearchParams();
    if (route.profileId !== undefined && route.serverId !== undefined) { query.set("profile", route.profileId); query.set("server", route.serverId); }
    return `#/extensions/${encodeURIComponent(route.extensionId)}${query.size ? `?${query}` : ""}`;
  }
  return `#/${route.kind}`;
}

function decodeHashComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function sameOrchestratorOrigin(left: string, right: string): boolean {
  try {
    return normalizeOrchestratorOrigin(left) === normalizeOrchestratorOrigin(right);
  } catch {
    return false;
  }
}

async function withDesktopWindowThemeLock(apply: () => Promise<void>): Promise<void> {
  await (window.navigator.locks?.request("joko:desktop-window-theme:v1", apply) ?? apply());
}

function applyTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme;
  const dark = theme === "dark" || (theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
  void window.jokoDesktop?.remoteDesktop?.setAppearance?.(dark).catch(() => undefined);
  applyFavicon(dark);
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", dark ? "#0d0d0d" : "#f2f2f2");
}

function applyWindowZoom(value: number): void {
  const windowZoom = clampWindowZoom(value);
  const nativeZoom = window.jokoDesktop?.window.setZoomFactor;
  if (nativeZoom !== undefined) {
    document.documentElement.style.removeProperty("zoom");
    void nativeZoom(windowZoom).catch(() => undefined);
    return;
  }
  document.documentElement.style.setProperty("zoom", String(windowZoom));
}

export function trustedReusablePairingProfiles(
  profiles: readonly ConnectionProfile[],
  origin: string,
  serverId: string,
  expectedEndpointPublicKey?: string
): readonly ConnectionProfile[] {
  return profiles
    .filter((profile) => profile.managedLocal !== true
      && (expectedEndpointPublicKey === undefined || profile.endpointPublicKey === expectedEndpointPublicKey)
      && profile.serverId === serverId
      && sameOrchestratorOrigin(profile.origin, origin))
    .sort((left, right) => (right.lastConnectedAt ?? 0) - (left.lastConnectedAt ?? 0));
}

function applyFavicon(dark: boolean): void {
  const link = document.querySelector<HTMLLinkElement>("#joko-favicon");
  const request = ++faviconRequest;
  const iconUrl = dark ? DARK_APP_ICON_URL : LIGHT_APP_ICON_URL;
  if (link !== null) {
    link.type = "image/svg+xml";
    link.href = iconUrl;
  }
  const desktop = window.jokoDesktop;
  const documentQuery = new URLSearchParams(window.location.search);
  if (desktop === undefined || documentQuery.has("sessionWindow") || documentQuery.has("extensionWindow")) return;
  const icon = new Image();
  icon.decoding = "async";
  icon.onload = () => {
    if (request !== faviconRequest) return;
    const canvas = document.createElement("canvas");
    canvas.width = FAVICON_SIZE;
    canvas.height = FAVICON_SIZE;
    const context = canvas.getContext("2d");
    if (context === null) return;
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";
    context.drawImage(icon, 0, 0, FAVICON_SIZE, FAVICON_SIZE);
    const dataUrl = canvas.toDataURL("image/png");
    void desktop.setTrayIcon(dataUrl).catch(() => undefined);
  };
  icon.src = iconUrl;
}

function requireLocal(value: LocalState | undefined): LocalState {
  if (value === undefined) throw new Error("Local UI state is not ready.");
  return value;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : "Unexpected error";
}

function safeNavigationOwnerCurrent(isCurrent: () => boolean): boolean {
  try {
    return isCurrent();
  } catch {
    return false;
  }
}

export type { InteractionView, PermissionMode };
