import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { parseDeviceLink, parseDeviceAuthorizationReview, type DeviceAuthorizationReview as Review } from '@joko/connection-transport/device-authorization';
import { DeviceAuthorizationReview } from './components/DeviceAuthorizationReview.js';
import type { CSSProperties, JSX, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from "react";
import { AlertTriangle, ArrowLeft, ArrowRight, Bell, CircleAlert, CirclePlus, Info, Menu, RefreshCcw, ServerCrash, Sparkles, X } from "lucide-react";
import { buildPublicTaskLink, localizeWorktreeRestoreMessage, taskSnoozeDeadline, type TaskSnoozeChoice } from "@joko/contracts";
import { appRouteHash, extensionBackgroundTaskForRoute, useAppController } from "./controller.js";
import { useAppDefaultModelBridge } from "./app-default-model-bridge.js";
import { useRemoteSettingsNavigation } from "./use-remote-settings-navigation.js";
import { hasPresetMotion, presetBackground } from "./wallpaper-presets.js";
import { usePluginWallpaper } from "./plugin-wallpaper.js";
import { currentWallpaper, useWallpaperSettings, wallpaperStyle } from "./wallpaper-settings.js";
import { WallpaperVideo } from "./components/WallpaperVideo.js";
import type { AppController, AppRoute, ControllerState, RemoteMachineLiveSnapshot, RemotePartnerBinding } from "./controller.js";
import { translate } from "./i18n.js";
import { collectNavigationMessageMatches } from "./machine-federation.js";
import type { ComposerDraft, ComposerFileSelectionQuoteDraft, ConnectionProfile, InboxTaskSource, InteractionView, SessionMessageSearchMatchView, SessionView, TargetView, TimelineHistoryCursorView, TimelineItemView } from "./model.js";
import { fileAttachmentInsertionFor, type EditableImageSource, type FileAttachmentInsertion } from "./file-attachment-insertion.js";
import { fileSelectionQuoteInsertionFor, type FileSelectionQuoteInsertion } from "./file-selection-quote-insertion.js";
import { ConnectionScreen } from "./components/ConnectionScreen.js";
import { DesktopRemoteDesktopViewerBridge } from "./components/DesktopRemoteDesktopViewerBridge.js";
import { desktopRemoteDesktopViewerOwner, openDesktopRemoteDesktopViewer } from "./remote-desktop-viewer-bridge.js";
import { AppErrorBoundary, routeErrorBoundaryKey } from "./components/ErrorBoundary.js";
import { resolveComposerAttachmentPolicy } from "./components/composer-behavior.js";
import { reviewRunForReviewerSession } from "./components/reviewer-session.js";
import { mergeTimelineWindows } from "./components/timeline-behavior.js";
import { TimelineHistoryCache, timelineHistoryOwnerKey } from "./timeline-history-cache.js";
import { PartnerAvatarProvider } from "./components/PartnerAvatar.js";
import {
  clampNavigationDragWidth,
  finalizeNavigationDrag,
  NAVIGATION_DEFAULT_WIDTH,
  navigationLayoutForResizeKey,
  navigationModeForDragWidth,
  navigationVisualWidth,
  type NavigationMode
} from "./navigation-layout.js";
import { ArchiveSessionDialog, BulkDeleteSessionDialog, DeleteSessionDialog, RenameSessionDialog } from "./components/SessionDialogs.js";
import { TaskTagDialog } from "./components/TaskTags.js";
import { NewSessionPage } from "./components/NewSessionPage.js";
import { usePluginVisibility } from "./components/extension-visibility.js";
import { DesktopWindowControls } from "./components/DesktopWindowControls.js";
import { DesktopPageSearchBar } from "./components/DesktopPageSearchBar.js";
import { DesktopPageSearchTextAccess } from "./components/desktop-page-search.js";
import { StartupUpdateOverlay } from "./components/StartupUpdateOverlay.js";
import { NativeTaskStatusBridge } from "./components/NativeTaskStatusBridge.js";
import { useDesktopMenuBar } from "./desktop-menu-bar.js";
import { DesktopRemoteDesktopStatus } from "./components/DesktopRemoteDesktopStatus.js";
import { TaskActivityProvider, TaskActivityBanner } from "./components/TaskActivity.js";
import { DesktopGlobalVoiceBridge } from "./components/DesktopGlobalVoiceBridge.js";
import { DesktopExtensionFormHost } from "./components/DesktopExtensionFormHost.js";
import { RuntimeProcessMonitorBroker } from "./components/RuntimeProcessMonitorBroker.js";
import { RuntimeProcessMonitorWindow } from "./components/RuntimeProcessMonitorWindow.js";
import { VisionBridgeToasts } from "./components/VisionBridgeToasts.js";
import { Sidebar, sidebarSessionElementsInVisualOrder, visibleSidebarSessionIds } from "./components/Sidebar.js";
import { TaskSharingInvitationDialog, TaskSharingNavigation } from "./components/TaskSharingSettings.js";
import { TaskSharingSession } from "./components/TaskSharingSession.js";
import { offerTaskSharingInvitation, clearTaskSharingInvitation } from "./task-sharing-invitation.js";
import { PortableSessionDialogHost, type PortableSessionImportRequest } from "./components/PortableSessionDialogHost.js";
import { TaskCopyDialog } from "./components/TaskCopyDialog.js";
import { taskCopySourceSupported } from "./task-copy-ui.js";
import { authenticatedConnectionKey } from "./connection-owner.js";
import { DesktopVoiceConversationHost } from "./components/DesktopVoiceConversation.js";
import { ProductFeedbackPage } from "./components/ProductFeedbackPage.js";
import { RemoteDesktopConsentDialog } from "./components/RemoteDesktopConsentDialog.js";
import { MergedTaskArchive } from "./components/MergedTaskArchive.js";
import { useOfflineTaskInbox, usePairedTaskInbox } from "./offline-task-inbox.js";
import type { RemoteInboxChoice } from "./task-inbox-sources.js";
import type { PortableSessionImportOwner } from "./portable-session-import-connection.js";
import { PortableSessionDropTarget } from "./components/PortableSessionDropTarget.js";
import { SplitGroupTitles } from "./components/SidebarPartnerView.js";
import { SessionSplitView } from "./components/SessionSplitView.js";
import { WorkspaceFilesRoute } from "./components/WorkspaceFilesRoute.js";
import type { WorkspaceFileReconnectDraft } from "./components/workspace-file-editor.js";
import { createInspectorTurnReviewRequest, type InspectorTurnReviewRequest } from "./components/inspector-review-focus.js";
import { activateDetachedInspectorWindow } from "./components/inspector-detach.js";
import { ProjectLinkContext, projectLinkForClipboard, useProjectLocation, visibleLinkedProject } from "./project-link-navigation.js";
import { requestWorkspaceDocumentLeave } from "./workspace-document-lifecycle.js";
import { useNewSessionSubmission, type NewSessionAcceptanceOwner } from "./use-new-session-submission.js";
import { useViewedWorkerAttention, workerPaneOwner, type WorkerAttentionReceipts } from "./use-viewed-worker-attention.js";
import { ordinaryViewedTask, useViewedTaskAttention } from "./use-viewed-task-attention.js";
import type { FirstInputAcceptance, RegionCaptureTaskAttachment } from "./new-session-flow.js";
import { attachRegionCapture, releaseCaptureTickets } from "./region-capture-composer.js";
import {
  comboToElectronAccelerator, currentAppShortcutPlatform, effectiveAppShortcutCombos, isPartnerShortcutId,
  matchesAppShortcutEvent, partnerIdFromShortcut, type AppShortcutId, type AppShortcutOverrides
} from "./app-shortcuts.js";
import { useAwayGuardShortcut } from "./use-away-guard-shortcut.js";
import {
  createDesktopApplicationMenuCommandQueue,
  desktopApplicationMenuAccelerators,
  desktopUpdateCheckNotice,
  type DesktopUpdateCheckNotice,
  type DesktopApplicationMenuPreferenceView
} from "./desktop-application-menu.js";
import { useAppShortcut } from "./use-app-shortcut.js";
import { shortcutAvailableInWindow } from "./components/AppShortcutsSettings.js";
import { canOpenShortcutDialog, ShortcutHelpDialog } from "./components/ShortcutHelpDialog.js";
import { GlobalCommandPalette, type WindowCommands } from "./components/GlobalCommandPalette.js";
import { useExtensionViewCommands } from "./components/ExtensionViewCommands.js";
import { VimNavigation } from "./components/VimNavigation.js";
import { vimOwnsShortcut } from "./vim-navigation.js";
import { captureTaskCommandFocus, focusedCommandTask, paletteDevices, paletteProjects, paletteTasks, type PaletteProjectNavigation, type PaletteTaskScope, type TaskCommandFocus } from "./components/command-palette-tasks.js";
import { dispatchAppInputComposerAction, dispatchAppInputOwnedCommand } from "./app-input-owners.js";
import { EMPTY_SESSION_VISIT_HISTORY, sessionVisitTarget, updateSessionVisitHistory } from "./session-visit-history.js";
import { useSessionHistoryInput } from "./use-session-history-input.js";
import { windowZoomAfterIntent, type WindowZoomIntent } from "./appearance-settings.js";
import { GAMEPAD_PANEL_EVENT, useGamepadInput } from "./gamepad-client.js";
import { toggleGamepadFullscreen } from "./gamepad-fullscreen.js";
import { currentGamepadTaskRoot, isGamepadInspectorAction, type GamepadInspectorRequest } from "./gamepad-actions.js";
import { isStartupUpdateInteractionBlocked } from "./startup-update-interaction.js";
import { promptRecommendationOwnerKey, promptRecommendationStore } from "./prompt-recommendation-store.js";
import { visionBridgeToastStore } from "./vision-bridge-toast-store.js";
import { useDocumentForeground } from "./document-foreground.js";
import { deleteScheduleWithGeneratedSessions, prepareScheduleDeletion } from "./schedule-deletion.js";
import { ComputerDriverNotice, driverNoticeMatches } from "./components/ComputerDriverNotice.js";
import { SessionNotificationTracker, shouldDispatchSessionNotifications } from "./session-notifications.js";
import { hasUnrecoveredScheduleFailure, ScheduleNotificationTracker } from "./schedule-notifications.js";
import { PartnerNetworkNotices, networkNoticeMatches } from "./partner-network-notifications.js";
import { projectDesktopNotificationTitle } from "./desktop-notification-projection.js";
import {
  reconcileSessionAttentionBadgeProjection,
  type SessionAttentionBadgeKey
} from "./session-attention-badge.js";
import {
  projectSidebarReadAttention,
  retrySessionAttentionAcknowledgement,
  SessionAttentionAcknowledgementRetryTracker,
  sessionAttentionAcknowledgementKey,
  sidebarAttentionReadKey,
  sidebarOwnerLayoutFor,
  ordinaryActiveTask,
  viewerAttentionCursorWhenHistoryReady
} from "./sidebar-layout.js";
import type { RunAction } from "./components/types.js";
import {
  browserFileFromDesktopFile,
  portableSessionTargetOptions,
  portableSessionWorktreeProbeTargetIds
} from "./portable-session-ui.js";
import { Button, EmptyState, ErrorBanner, IconButton, Modal, Spinner, cx } from "./components/ui.js";
import {
  busyTeamSessionsForMove,
  discoverActiveCollaborationWorkerSessionIds,
  nextRunningTaskMoveRetry,
  resolvePendingRunningTaskMove,
  runningTaskMoveDelayMs,
  type PendingRunningTaskMove,
  type RunningTaskMoveMode
} from "./running-task-move.js";
import {
  MAXIMUM_SESSION_SPLIT_PANES,
  addSessionSplit,
  readSessionSplitLayout,
  reconcileSessionSplit,
  removeSessionSplit,
  replaceSessionSplit,
  sessionSplitPanes,
  sessionSplitSessionIds,
  splitPaneId,
  conversationPane,
  type SplitConversation,
  writeSessionSplitLayout,
  type SessionSplitLayout,
  type SessionSplitSide
} from "./session-split-layout.js";
import { isSessionApplicationWindow, openSessionWindowFallback, sessionTaskLink, type SessionWindowMessageAnchor } from "./session-window-navigation.js";
import { partnerSourceKey } from "./partner-sources.js";
import { usePartnerSplitDrop } from "./partner-split-drag.js";
import { partnerApplicationWindowIdentity, partnerWindowMatchesProfile } from "./partner-window-navigation.js";
import {
  DesktopDeepLinkDeliveryOrder,
  desktopDeepLinkAppRoute,
  desktopDeepLinkNavigationMatchesRoute,
  desktopDeepLinkRouteHash
} from "./desktop-deep-link-navigation.js";
import { isExtensionApplicationWindow } from "./extension-window-navigation.js";
import { INSPECTOR_EDGES, inspectorLayoutOwner, openInspectorExtension, readInspectorLayout } from "./components/inspector-layout.js";
import "./components/inspector-dock.css";
import { CLIENT_LAYOUT_RESET_EVENT, subscribeClientLayoutResetOccurrence } from "./client-layout-reset.js";
import {
  applySessionProjectOverrides,
  reconcileSessionProjectOverrides,
  rollbackSessionProjectOverride,
  sameSessionProjectPlacement,
  sessionProjectDestinationCollapsePatch,
  sessionProjectMoveBlock,
  sidebarDeletionRedirect,
  type SessionProjectNavigationPlacement
} from "./session-project-navigation.js";
import { isRuntimeProcessMonitorWindow } from "./runtime-process-monitor-window.js";
import { ExtensionMainViewPage } from "./components/ExtensionMainViewPage.js";
import { createProviderModelRefreshLifecycle } from "./provider-model-refresh-lifecycle.js";
import type { NewSessionProjectPickerRequest } from "./components/NewSessionPage.js";
import { projectArtworkSource } from "./components/ProjectArtwork.js";
import type { ObjectiveDialogHandoffRequest } from "./components/ObjectiveIndicator.js";
import type { MessageForkCompletion } from "./components/SessionPane.js";
import type { DedicatedHardwareCommand, DedicatedHardwareTaskCatalog } from "./dedicated-hardware.js";
import {
  createDedicatedHardwareTaskCatalog,
  useDedicatedHardwareInput,
  useDedicatedHardwareTaskCatalogPublisher,
  visibleDedicatedHardwareTaskOrder
} from "./dedicated-hardware-app.js";
import { useDedicatedHardwareCollaborationCatalog,
  type DedicatedHardwareCollaborationSource } from "./dedicated-hardware-collaboration.js";
import {
  peerWorktreeArchiveBlocker,
  prefetchWorktreeRemovalPreflight,
  sameWorktreeRemovalSummary,
  withActiveLeadWarnings,
  summarizeWorktreeRemovalPreflights,
  summarizeSessionArchivePreflights,
  type WorktreeRemovalPreflightSummary
} from "./worktree-removal-preflight.js";
import { deleteSelectedTasks } from "./task-deletion-receipt.js";
import { reviewTaskBatch, type TaskBatchReview, type TaskBatchSelection } from "./task-batch.js";
import { PartnerConversationScope } from "./components/PartnerConversation.js";
import { PartnerGroupPage, PartnerGroupsNavigation } from "./components/PartnerGroups.js";
import { PartnerNetworkPage, PartnerNetworkNavigation } from "./components/PartnerNetwork.js";

const SessionPane = lazy(async () => ({ default: (await import("./components/SessionPane.js")).SessionPane }));

type PendingDesktopDeepLinkDelivery =
  | {
    readonly kind: "route";
    readonly delivery: JokoDesktopDeepLinkDelivery;
    readonly navigation: Exclude<JokoDesktopDeepLinkNavigation, { readonly kind: "portable" | 'deviceInvitation' | 'deviceApproval' | "networkMessageLink" | "projectLink" }>;
    readonly expectedHash: string;
    readonly sourceNavigationRevision: number;
    readonly rendererOccurrence: object;
  }
  | {
    readonly kind: "portable";
    readonly delivery: JokoDesktopDeepLinkDelivery;
    readonly requestId: number;
    readonly rendererOccurrence: object;
  };
const Inspector = lazy(async () => ({ default: (await import("./components/InspectorWorkspace.js")).InspectorWorkspace }));
const SchedulesRoute = lazy(async () => ({ default: (await import("./components/SchedulesPage.js")).SchedulesRoute }));
const ProjectsPage = lazy(async () => ({ default: (await import("./components/ProjectsPage.js")).ProjectsPage }));
const TaskInboxPage = lazy(async () => ({ default: (await import("./components/TaskInboxPage.js")).TaskInboxPage }));
const ColdTaskInboxPage = lazy(async () => ({ default: (await import("./components/TaskInboxPage.js")).ColdTaskInboxPage }));
const TaskSnoozeDialog = lazy(async () => ({ default: (await import("./components/TaskInboxPage.js")).TaskSnoozeDialog }));
const PartnersPage = lazy(async () => ({ default: (await import("./components/PartnersPage.js")).PartnersPage }));
const SettingsPage = lazy(async () => ({ default: (await import("./components/SettingsPage.js")).SettingsPage }));
const FirstSetupPreview = lazy(async () => ({ default: (await import("./components/FirstSetupPreview.js")).FirstSetupPreview }));
const StandaloneAboutPage = lazy(async () => ({ default: (await import("./components/SettingsPage.js")).StandaloneAboutPage }));
const ToolsPage = lazy(async () => ({ default: (await import("./components/ToolsPage.js")).ToolsPage }));
const EMPTY_TIMELINE: readonly TimelineItemView[] = [];
const MAXIMUM_MESSAGE_DEEP_LINK_HISTORY_PAGES = 256;
const JOKO_PRODUCT_FEEDBACK_URL = "https://github.com/JokoAgent/joko/issues/new";
const JOKO_DOCUMENTATION_URL = "https://github.com/JokoAgent/joko";

interface ActiveTimelineHistory {
  readonly nativePage?: { readonly owner: string; readonly markers: readonly string[]; readonly items: readonly TimelineItemView[] };
  readonly workerOwner?: string;
  readonly ownerKey?: string;
  readonly sourceVersion?: string;
  readonly sessionId: string;
  readonly generation: bigint;
  readonly historyRevision: bigint;
  readonly items: readonly TimelineItemView[];
  readonly nextBeforeCursor?: TimelineHistoryCursorView;
  readonly initialized: boolean;
  readonly loading: boolean;
  readonly error?: string;
}

// Hydration can publish a native branch marker to the event stream *after*
// the corresponding history response was rendered. Keep only the actual
// first page that contains this exact marker, never a merged or cached prefix.
function nativePageOwner(state: ControllerState, session: SessionView | undefined) {
  const connection = authenticatedConnectionKey(state);
  if (!connection || !session || state.sessionAccess || state.taskSource?.kind === "joined") return undefined;
  return JSON.stringify([connection, session.id, String(session.generation)]);
}

function confirmedNativePage(state: ControllerState, session: SessionView | undefined, history?: ActiveTimelineHistory) {
  const page = history?.nativePage;
  const marker = session && state.snapshot.timelineNativeMarkerBySession?.get(session.id);
  return page && marker && page.owner === nativePageOwner(state, session) && page.markers.includes(marker) ? page : undefined;
}

interface SplitMessageFork extends MessageForkCompletion {
  readonly paneKey: string;
  readonly sourceSessionId: string;
}

interface MessageDeepLinkHistorySearch {
  readonly key: string;
  readonly seenCursors: Set<string>;
  pageRequests: number;
  lastCursor?: TimelineHistoryCursorView;
}

interface NavigationDragState {
  readonly pointerId: number;
  readonly startX: number;
  readonly startWidth: number;
  readonly visualWidth: number;
  readonly mode: Exclude<NavigationMode, "hidden">;
}

interface RemovalNavigation {
  readonly fallbackSessionIds?: readonly string[];
  readonly deletion?: { readonly order: readonly string[]; readonly viewedId?: string };
}

interface SessionDeleteDialogRequest {
  readonly owner: string;
  readonly onSettled?: (released: ReadonlySet<string>) => void;
  readonly sessions: readonly SessionView[];
  readonly preflight: WorktreeRemovalPreflightSummary;
}

interface SessionArchiveDialogRequest {
  readonly sessions: readonly SessionView[];
  readonly preflight?: WorktreeRemovalPreflightSummary;
  readonly onArchived?: () => void;
  readonly taskBatch?: TaskBatchRequest;
}

interface TaskBatchRequest extends TaskBatchReview {
  readonly ownerId: string;
  readonly connectionGeneration: number | undefined;
}

interface PendingObjectiveDialogHandoff extends ObjectiveDialogHandoffRequest {
  /** Allows the acceptance callback and its already-issued navigation to land
   * in either React batch, while retiring any later return to Home. */
  readonly acceptedNavigationRevision: number;
}

interface DesktopApplicationMenuActionTarget {
  readonly preferences: DesktopApplicationMenuPreferenceView;
  readonly openAbout: () => Promise<void>;
  readonly openHelp: () => Promise<void>;
  readonly openNewSession: () => Promise<void>;
  readonly openSettings: () => Promise<void>;
  readonly openTaskStatusSettings: () => Promise<void>;
  readonly checkForUpdates: () => Promise<void>;
  readonly setNavigationOpen: (open: boolean) => Promise<void>;
  readonly changeWindowZoom: (intent: WindowZoomIntent) => Promise<number>;
  readonly onError: (error: unknown) => void;
}

export function App(): JSX.Element {
  return (
    <AppErrorBoundary
      scope="app"
      resetAfterNavigation
      onBackToTasks={() => { window.location.hash = "#/tasks/"; }}
      onOpenSettings={() => { window.location.hash = "#/settings"; }}
    >
      <AppControllerRoot />
    </AppErrorBoundary>
  );
}

function AppControllerRoot(): JSX.Element {
  const runtimeProcessMonitor = typeof window !== "undefined" && isRuntimeProcessMonitorWindow(window.location);
  if (runtimeProcessMonitor) return <RuntimeProcessMonitorWindow />;
  return <ConnectedAppControllerRoot />;
}

function ConnectedAppControllerRoot(): JSX.Element {
  const controller = useAppController();
  const t = useCallback((key: Parameters<typeof translate>[1], values?: Parameters<typeof translate>[2]) => translate(controller.state.effectiveLocale, key, values), [controller.state.effectiveLocale]);
  const applicationWindowOwner = typeof window !== "undefined"
    && !isSessionApplicationWindow(window.location)
    && partnerApplicationWindowIdentity(window.location) === undefined
    && !isExtensionApplicationWindow(window.location);
  const profile = controller.state.connectionState === "connected" ? controller.state.activeProfile : undefined;
  return <><RuntimeProcessMonitorBroker controller={controller} />{applicationWindowOwner && <DesktopRemoteDesktopViewerBridge controller={controller} />}<StartupUpdateOverlay t={t} />{applicationWindowOwner && <DesktopGlobalVoiceBridge controller={controller} />}<DesktopExtensionFormHost controller={controller} t={t} /><AppWithController controller={controller} /><DesktopWindowControls t={t}
    performanceOwner={profile && { id: profile.id, key: JSON.stringify([profile.id, profile.serverId, profile.deviceId, profile.origin]) }} />
    {applicationWindowOwner && <RemoteDesktopConsentDialog locale={controller.state.effectiveLocale} />}</>;
}

/** Injectable application shell used by deterministic development harnesses. */
export function AppWithController(props: AppWithControllerProps): JSX.Element {
  const { state } = props.controller;
  return <DesktopVoiceConversationHost controller={props.controller}>
    <ApplicationWorkspace {...props} />
    <VimNavigation active={state.ready && state.activeProfile !== undefined && state.connectionState !== "disconnected"}
      routeKey={typeof window === "undefined" ? state.route.kind : window.location.hash}
      t={(key, values) => translate(state.effectiveLocale, key, values)} />
  </DesktopVoiceConversationHost>;
}

interface AppWithControllerProps {
  readonly controller: AppController;
  /** Development/test bootstrap only; ordinary product navigation sets this from a timeline action. */
  readonly initialInspectorSubagentFocusRequest?: { readonly sessionId: string; readonly runId: string; readonly requestId: number };
}

function ApplicationWorkspace({ controller, initialInspectorSubagentFocusRequest }: AppWithControllerProps): JSX.Element {
  const { state } = controller;
  const [deviceInvitation, setDeviceInvitation] = useState<string>();
  const [deviceReview, setDeviceReview] = useState<Review>();
  useEffect(() => {
    const receive = () => {
      if (!window.location.hash.startsWith('#joko=')) return;
      try {
        const incoming = parseDeviceLink(window.location.href);
        if (incoming.kind === 'review') { setDeviceReview(incoming.review); setDeviceInvitation(undefined); }
        else { setDeviceInvitation(window.location.href); setDeviceReview(undefined); }
        window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}#/`);
      } catch { /* Invalid incoming fragments never change the active connection. */ }
    };
    receive(); window.addEventListener('hashchange', receive);
    return () => window.removeEventListener('hashchange', receive);
  }, []);
  const wallpaper = usePluginWallpaper(controller.state, useWallpaperSettings().state.settings);
  const selectedWallpaper = currentWallpaper(wallpaper);
  const wallpaperActive = !!wallpaper && !!selectedWallpaper;
  const wallpaperVideo = selectedWallpaper?.video ? selectedWallpaper : undefined;
  const sessionApplicationWindow = typeof window !== "undefined" && isSessionApplicationWindow(window.location);
  const partnerApplicationWindow = typeof window !== "undefined" && partnerApplicationWindowIdentity(window.location) !== undefined;
  const extensionApplicationWindow = typeof window !== "undefined" && isExtensionApplicationWindow(window.location);
  const auxiliaryApplicationWindow = sessionApplicationWindow || partnerApplicationWindow || extensionApplicationWindow;
  const taskSharingInvitationOwner = useRef<string | undefined>(undefined);
  useEffect(() => {
    const key = state.activeProfile === undefined ? undefined : `${state.activeProfile.id}:${state.connectionGeneration}`;
    if (taskSharingInvitationOwner.current !== undefined && taskSharingInvitationOwner.current !== key) clearTaskSharingInvitation();
    taskSharingInvitationOwner.current = key;
  }, [state.activeProfile?.id, state.connectionGeneration]);
  useEffect(() => {
    if (auxiliaryApplicationWindow) return;
    const unsubscribe = window.jokoDesktop?.taskSharingInvitations?.subscribe(offerTaskSharingInvitation);
    return () => { unsubscribe?.(); clearTaskSharingInvitation(); };
  }, [auxiliaryApplicationWindow]);
  const remoteControlledProfile = state.activeProfile !== undefined
    && state.activeProfile.managedLocal !== true
    && state.profiles?.some(profile => profile.managedLocal === true) === true;
  useAppDefaultModelBridge(controller, !auxiliaryApplicationWindow && !remoteControlledProfile);
  useRemoteSettingsNavigation(controller, !auxiliaryApplicationWindow);
  useDesktopMenuBar(controller, !auxiliaryApplicationWindow);
  const dedicatedHardwareBridge = typeof window !== "undefined"
    && window.jokoDesktop?.capabilities.includes("hardware.dedicatedInput") === true
    ? window.jokoDesktop.dedicatedHardware
    : undefined;
  const t = useCallback((key: Parameters<typeof translate>[1], values?: Parameters<typeof translate>[2]) => translate(state.effectiveLocale, key, values), [state.effectiveLocale]);
  const connectionOwner = authenticatedConnectionKey(state);
  const visibility = usePluginVisibility(controller);
  const regionCaptureOwner = useRef(connectionOwner);
  regionCaptureOwner.current = connectionOwner;
  const [layoutNotice, setLayoutNotice] = useState<string>();
  const regionDestination = useRef({ controller, t });
  regionDestination.current = { controller, t };
  const [regionQueue, setRegionQueue] = useState<readonly (RegionCaptureTaskAttachment & { readonly owner: string })[]>([]);
  const regionAttachment = regionQueue[0];
  useEffect(() => {
    const capture = window.jokoDesktop?.regionCapture;
    if (!capture || !connectionOwner || auxiliaryApplicationWindow) return;
    let epoch: object | undefined = {};
    const retire = () => { epoch = undefined; releaseCaptureTickets(document, connectionOwner); setRegionQueue([]); };
    const restore = () => { epoch ??= {}; };
    window.addEventListener("pagehide", retire);
    window.addEventListener("pageshow", restore);
    const stop = capture.onAttachment(({ id, owner, name, bytes, action, language, draftKey }) => {
      const receiving = epoch;
      const current = () => receiving !== undefined && epoch === receiving && regionCaptureOwner.current === connectionOwner;
      if (!current() || connectionOwner !== owner) return;
      const file = new File([new Uint8Array(bytes)], name, { type: "image/png" });
      const failed = () => { if (current()) setLayoutNotice(regionDestination.current.t("composer.captureNotAttached")); };
      const deliver = async () => {
        if (action === "attach") {
          const outcome = await attachRegionCapture({ doc: document, owner, draftKey, image: { id, file, kind: "image" }, current,
            save: (destination, image, check) => regionDestination.current.controller.appendDetachedScreenshot?.(destination, image, check)
              ?? Promise.resolve(false) });
          if (!current() || outcome === "inserted") return;
          if (outcome === "stored") { setLayoutNotice(regionDestination.current.t("composer.captureStored")); return; }
          if (outcome === "unavailable") { failed(); return; }
        }
        setRegionQueue(previous => [...previous, { id, owner, action, language, file }]);
      };
      void deliver().catch(failed);
    });
    return () => {
      stop();
      retire();
      window.removeEventListener("pagehide", retire);
      window.removeEventListener("pageshow", restore);
    };
  }, [connectionOwner, auxiliaryApplicationWindow]);
  useEffect(() => {
    if (!regionAttachment || regionAttachment.owner !== connectionOwner) return;
    const { controller: destination } = regionDestination.current;
    const route = destination.state.route;
    if (route.kind !== "newSession" || route.contactsDraft !== undefined) {
      destination.navigate({ kind: "newSession" }, { isCurrent: () => regionCaptureOwner.current === connectionOwner });
    }
    const timeout = window.setTimeout(() => {
      setRegionQueue(queue => queue.filter(value => value !== regionAttachment));
      setLayoutNotice(regionDestination.current.t("composer.captureNotAttached"));
    }, 30_000);
    return () => window.clearTimeout(timeout);
  }, [connectionOwner, regionAttachment]);
  const [renameRequest, setRenameRequest] = useState<{
    readonly session: SessionView;
    readonly owner: string;
    readonly commandFocus?: TaskCommandFocus;
    readonly navigationRevision?: number;
  }>();
  const renameSubmitted = useRef(false);
  const requestRename = (session: SessionView, commandFocus?: TaskCommandFocus): void => {
    if (connectionOwner === undefined) return;
    renameSubmitted.current = false;
    setRenameRequest({ session, owner: connectionOwner, commandFocus, navigationRevision: state.navigationRevision });
  };
  const [taskTagSessionId, setTaskTagSessionId] = useState<string>();
  const [archiveRemoval, setArchiveRemoval] = useState<SessionArchiveDialogRequest>();
  const [selectionFlight, setSelectionFlight] = useState<{
    readonly deleting?: ReadonlySet<string>; readonly owner: string | undefined; readonly navigationRevision: number | undefined;
  }>();
  const removeCompletedSessions = useRef<((sessions: readonly SessionView[], navigate?: boolean, options?: RemovalNavigation) => void) | undefined>(undefined);
  const [deleteRemoval, setDeleteRemoval] = useState<SessionDeleteDialogRequest>();
  const [actionError, setActionError] = useState<string>();
  const [retryableMessageDeepLinkKey, setRetryableMessageDeepLinkKey] = useState<string>();
  const [applicationMenuNotice, setApplicationMenuNotice] = useState<(DesktopUpdateCheckNotice & { readonly id: number })>();
  const [busyAction, setBusyAction] = useState<string>();
  const [desktopPageSearchOpen, setDesktopPageSearchOpen] = useState(false);
  const actionFlightRef = useRef(0);
  const taskLinkCopyRef = useRef(0);
  const offlineInbox = useOfflineTaskInbox(controller, setLayoutNotice, t("inbox.offlineRejected"));
  const pairedInbox = usePairedTaskInbox(controller, setLayoutNotice, t("inbox.offlineRejected"));
  const inboxOwner = offlineInbox.offline ? offlineInbox.owner : connectionOwner;
  const [sessionProjectOverrides, setSessionProjectOverrides] = useState<ReadonlyMap<string, SessionProjectNavigationPlacement>>(() => new Map());
  const [movingSessionProjectIds, setMovingSessionProjectIds] = useState<ReadonlySet<string>>(() => new Set());
  const movingSessionProjectIdsRef = useRef<ReadonlySet<string>>(movingSessionProjectIds);
  movingSessionProjectIdsRef.current = movingSessionProjectIds;
  const [runningMoveDialog, setRunningMoveDialog] = useState<{
    readonly owner: string | undefined;
    readonly session: SessionView;
    readonly placement: SessionProjectNavigationPlacement;
    readonly destinationName: string;
    readonly teamSessionIds: readonly string[];
  }>();
  const [pendingRunningMoves, setPendingRunningMoves] = useState<ReadonlyMap<string, PendingRunningTaskMove>>(() => new Map());
  const runningMoveRequestSeqRef = useRef(0);
  const [sessionSplitLayout, setSessionSplitLayout] = useState<SessionSplitLayout>({});
  const [conversationNames, setConversationNames] = useState<ReadonlyMap<string, string>>(new Map());
  const setConversationTitle = useCallback((key: string, name: string) => {
    setConversationNames(names => names.get(key) === name ? names : new Map(names).set(key, name));
  }, []);
  const [focusedSplitSessionId, setFocusedSplitSessionId] = useState<string>();
  const [splitMessageForks, setSplitMessageForks] = useState<readonly SplitMessageFork[]>([]);
  const [portableExportSession, setPortableExportSession] = useState<SessionView>();
  const [taskCopyRequest, setTaskCopyRequest] = useState<{ readonly owner: string; readonly session: SessionView }>();
  const [snoozeRequest, setSnoozeRequest] = useState<{ readonly owner: string; readonly sessionId: string; readonly generation: bigint }>();
  const [portableImportRequest, setPortableImportRequest] = useState<PortableSessionImportRequest>();
  const portableImportOwner = useMemo<PortableSessionImportOwner | undefined>(() => connectionOwner === undefined ? undefined : {
    key: connectionOwner,
    api: {
      inspectPortableSessionImport: controller.inspectPortableSessionImport,
      unlockPortableSessionImport: controller.unlockPortableSessionImport,
      cancelPortableSessionImport: controller.cancelPortableSessionImport,
      commitPortableSessionImport: controller.commitPortableSessionImport,
      retryPortableSessionActivation: controller.retryPortableSessionActivation
    }
  }, [connectionOwner, controller.inspectPortableSessionImport, controller.unlockPortableSessionImport,
    controller.cancelPortableSessionImport, controller.commitPortableSessionImport, controller.retryPortableSessionActivation]);
  const portableImportOwnerRef = useRef(portableImportOwner);
  portableImportOwnerRef.current = portableImportOwner;
  useEffect(() => {
    if (!portableImportRequest) return;
    if (!portableImportRequest.owner && portableImportOwner) {
      // A cold OS handoff binds once, when the user establishes its first connection.
      setPortableImportRequest(current => current === portableImportRequest ? { ...current, owner: portableImportOwner } : current);
    } else if (portableImportRequest.owner && portableImportRequest.owner.key !== portableImportOwner?.key) {
      setPortableImportRequest(current => current === portableImportRequest ? undefined : current);
    }
  }, [portableImportOwner, portableImportRequest]);
  const [pendingDesktopDeepLinkDelivery, setPendingDesktopDeepLinkDelivery] = useState<PendingDesktopDeepLinkDelivery>();
  const [portableWorktreeTargetIds, setPortableWorktreeTargetIds] = useState<ReadonlySet<string>>(() => new Set());
  const [sessionWindowNavigation, setSessionWindowNavigation] = useState(() => ({
    mode: "hidden" as NavigationMode,
    width: NAVIGATION_DEFAULT_WIDTH
  }));
  const setWindowNavigationLayout = useCallback((layout: { readonly mode: NavigationMode; readonly width: number }): void => {
    if (auxiliaryApplicationWindow) {
      setSessionWindowNavigation(layout);
      return;
    }
    void controller.setNavigationLayout(layout);
  }, [auxiliaryApplicationWindow, controller]);
  const setWindowNavigationOpen = useCallback((open: boolean): void => {
    if (auxiliaryApplicationWindow) {
      setSessionWindowNavigation((current) => ({ ...current, mode: open ? "expanded" : "hidden" }));
      return;
    }
    void controller.setNavigationOpen(open);
  }, [auxiliaryApplicationWindow, controller]);
  const effectiveNavigationOpen = auxiliaryApplicationWindow
    ? sessionWindowNavigation.mode !== "hidden"
    : state.preferences.navigationOpen;
  const [searchTimelineWindow, setSearchTimelineWindow] = useState<{
    readonly ownerKey: string | undefined;
    readonly linkKey: string;
    readonly items: readonly TimelineItemView[];
  }>();
  const [timelineHistory, setTimelineHistory] = useState<ActiveTimelineHistory>();
  const timelineHistoryCacheRef = useRef(new TimelineHistoryCache());
  const timelineHistoryConnectionRef = useRef(state.connectionState);
  useEffect(() => { timelineHistoryCacheRef.current.clear(); }, [state.activeProfile?.id, state.activeProfile?.origin, state.activeProfile?.serverId]);
  useEffect(() => {
    if (!timelineHistory?.initialized || timelineHistory.loading || timelineHistory.error) return;
    const { nativePage: _page, ...cached } = timelineHistory;
    timelineHistoryCacheRef.current.set(cached);
  }, [timelineHistory]);
  const promptRecommendationOwnerRef = useRef<{ readonly initialized: boolean; readonly key?: string }>({ initialized: false });
  const promptRecommendationConnectionOwner = state.activeProfile === undefined ? undefined : JSON.stringify([state.activeProfile.serverId, state.activeProfile.id]);
  const promptRecommendationOwner = promptRecommendationOwnerKey(state.ready && state.connectionState === "connected" ? state.activeProfile : undefined, {
    locale: state.effectiveLocale,
    revision: state.snapshot.settings.auxiliaryText.revision,
    runtimeRevision: state.snapshot.settings.auxiliaryText.runtimeRevision,
    enabled: state.snapshot.settings.promptRecommendation.enabled
  });
  useLayoutEffect(() => {
    promptRecommendationStore.setOwner(promptRecommendationOwner);
    if (!promptRecommendationOwnerRef.current.initialized) {
      promptRecommendationOwnerRef.current = {
        initialized: true,
        ...(promptRecommendationConnectionOwner === undefined ? {} : { key: promptRecommendationConnectionOwner })
      };
    } else if (promptRecommendationOwnerRef.current.key !== promptRecommendationConnectionOwner) {
      visionBridgeToastStore.reset();
      promptRecommendationOwnerRef.current = {
        initialized: true,
        ...(promptRecommendationConnectionOwner === undefined ? {} : { key: promptRecommendationConnectionOwner })
      };
      // connect() intentionally retains the previous owner's Snapshot while
      // the new transport is connecting. Never seed the new owner store from
      // that stale running edge; the next authoritative Snapshot observes it.
      return;
    }
    if (promptRecommendationOwner === undefined) return;
    promptRecommendationStore.observe(
      state.snapshot.sessions,
      state.snapshot.settings.promptRecommendation,
      state.snapshot.backgroundTasks
    );
  }, [promptRecommendationConnectionOwner, promptRecommendationOwner, state.snapshot.backgroundTasks, state.snapshot.sessions, state.snapshot.settings.promptRecommendation.available, state.snapshot.settings.promptRecommendation.enabled]);
  // AppController is a state-bearing facade and may receive a fresh identity
  // for one snapshot push. Reset only when this application owner unmounts.
  useEffect(() => () => {
    promptRecommendationStore.reset();
    visionBridgeToastStore.reset();
  }, []);
  const [timelineFocusRequest, setTimelineFocusRequest] = useState<{
    readonly profileId: string | undefined;
    readonly sessionId: string;
    readonly generation: bigint;
    readonly historyRevision: bigint;
    readonly itemId: string;
    readonly requestId: number;
  }>();
  const [inspectorSubagentFocusRequest, setInspectorSubagentFocusRequest] = useState(initialInspectorSubagentFocusRequest);
  const [inspectorTurnReviewFocusRequest, setInspectorTurnReviewFocusRequest] = useState<InspectorTurnReviewRequest>();
  const [inspectorGamepadRequest, setInspectorGamepadRequest] = useState<GamepadInspectorRequest>();
  const [projectPickerRequest, setProjectPickerRequest] = useState<NewSessionProjectPickerRequest>();
  const [navigationDrag, setNavigationDrag] = useState<NavigationDragState>();
  const navigationDragRef = useRef<NavigationDragState | undefined>(undefined);
  const [inspectorDetached, setInspectorDetached] = useState(false);
  const [fileSelectionQuoteInsertion, setFileSelectionQuoteInsertion] = useState<FileSelectionQuoteInsertion>();
  const [fileAttachmentInsertion, setFileAttachmentInsertion] = useState<FileAttachmentInsertion>();
  const [objectiveDialogHandoff, setObjectiveDialogHandoff] = useState<PendingObjectiveDialogHandoff>();
  const timelineFocusRequestIdRef = useRef(0);
  const inspectorSubagentFocusRequestIdRef = useRef(0);
  const inspectorTurnReviewFocusRequestIdRef = useRef(0);
  const inspectorGamepadRequestIdRef = useRef(0);
  const projectPickerRequestIdRef = useRef(0);
  const fileSelectionQuoteInsertionIdRef = useRef(0);
  const fileAttachmentInsertionIdRef = useRef(0);
  const applicationMenuNoticeIdRef = useRef(0);
  const timelineHistoryRequestIdRef = useRef(0);
  const messageJumpGenerationRef = useRef(0);
  const handledMessageDeepLinkRef = useRef<string | undefined>(undefined);
  const loadingMessageDeepLinkRef = useRef<string | undefined>(undefined);
  const failedMessageDeepLinkRef = useRef<string | undefined>(undefined);
  const currentMessageDeepLinkRef = useRef<string | undefined>(undefined);
  const messageDeepLinkHistorySearchRef = useRef<MessageDeepLinkHistorySearch | undefined>(undefined);
  const portableImportRequestIdRef = useRef(0);
  const desktopDeepLinkRequestAbortRef = useRef<AbortController | undefined>(undefined);
  const removalRequestGenerationRef = useRef(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const appShellRef = useRef<HTMLDivElement>(null);
  const inspectorDockOwner = inspectorLayoutOwner(state.activeProfile);
  const initialInspectorSide = useMemo<"left" | "right">(() => {
    try { return window.localStorage.getItem("joko.session.inspectorSide") === "left" ? "left" : "right"; } catch { return "right"; }
  }, [inspectorDockOwner]);
  const appShellMounted = state.ready && state.activeProfile !== undefined && state.connectionState !== "disconnected"
    && !(state.connectionState === "connecting" && state.snapshot.revision === 0n);
  useLayoutEffect(() => {
    const app = appShellRef.current;
    if (app === null) return;
    const sizes = inspectorDockOwner === undefined ? undefined : readInspectorLayout(inspectorDockOwner).sizes;
    for (const edge of INSPECTOR_EDGES) {
      const value = sizes?.[edge];
      if (value === undefined) app.style.removeProperty(`--joko-dock-${edge}-size`);
      else app.style.setProperty(`--joko-dock-${edge}-size`, `${value}px`);
    }
  }, [appShellMounted, inspectorDockOwner]);
  const controllerRef = useRef(controller);
  controllerRef.current = controller;
  useEffect(() => {
    const request = projectPickerRequest;
    if (request === undefined) return;
    const profile = state.activeProfile;
    const navigationRevision = state.navigationRevision ?? 0;
    if (state.connectionState !== "connected" || profile?.id !== request.profileId || profile.serverId !== request.serverId
      || state.snapshot.generation !== request.connectionGeneration
      || navigationRevision < request.sourceNavigationRevision || navigationRevision > request.sourceNavigationRevision + 1
      || navigationRevision !== request.sourceNavigationRevision && state.route.kind !== "newSession") {
      setProjectPickerRequest(undefined);
    }
  }, [projectPickerRequest, state.activeProfile, state.connectionState, state.navigationRevision, state.route.kind, state.snapshot.generation]);
  useEffect(() => () => { projectPickerRequestIdRef.current += 1; }, []);
  const removalOwnerId = !state.ready || state.connectionState !== "connected" || state.activeProfile === undefined
    ? undefined
    : JSON.stringify([state.activeProfile.serverId, state.activeProfile.id]);
  useEffect(() => {
    removalRequestGenerationRef.current += 1;
    setArchiveRemoval(undefined);
    setDeleteRemoval(undefined);
    setSelectionFlight(undefined);
  }, [removalOwnerId, connectionOwner]);
  const providerModelRefreshLifecycleRef = useRef<ReturnType<typeof createProviderModelRefreshLifecycle> | undefined>(undefined);
  providerModelRefreshLifecycleRef.current ??= createProviderModelRefreshLifecycle({
    refresh: async () => {
      const backendIds = new Set(controllerRef.current.state.snapshot.providers
        .filter((provider) => provider.ownerManaged)
        .map((provider) => provider.backendId));
      await Promise.all([...backendIds].map((backendId) =>
        controllerRef.current.refreshProviderModels(backendId, undefined, true)));
    }
  });
  const providerModelRefreshOwnerKey = state.activeProfile?.id;
  const providerModelRefreshLifecycleAvailable = !auxiliaryApplicationWindow &&
    window.jokoDesktop?.capabilities.includes("provider.modelCatalogLifecycle") === true;
  useEffect(() => {
    providerModelRefreshLifecycleRef.current?.syncConnection({
      connected: providerModelRefreshLifecycleAvailable && state.connectionState === "connected",
      ...(providerModelRefreshOwnerKey === undefined ? {} : { ownerKey: providerModelRefreshOwnerKey })
    });
  }, [providerModelRefreshLifecycleAvailable, providerModelRefreshOwnerKey, state.connectionState]);
  useEffect(() => {
    if (!providerModelRefreshLifecycleAvailable) return;
    return window.jokoDesktop?.modelCatalog.onRefreshLifecycle((hint) => {
      providerModelRefreshLifecycleRef.current?.request(hint);
    });
  }, [providerModelRefreshLifecycleAvailable]);
  const portableImportTargets = useMemo(() => portableSessionTargetOptions(state.snapshot), [state.snapshot]);
  const portableWorktreeProbeTargetKey = portableSessionWorktreeProbeTargetIds(state.snapshot).join("\u0000");
  useEffect(() => {
    if (portableImportRequest?.owner === undefined || portableImportRequest.owner.key !== portableImportOwner?.key) {
      setPortableWorktreeTargetIds((current) => current.size === 0 ? current : new Set());
      return;
    }
    const targetIds = portableWorktreeProbeTargetKey === "" ? [] : portableWorktreeProbeTargetKey.split("\u0000");
    const abort = new AbortController();
    setPortableWorktreeTargetIds(new Set());
    void Promise.all(targetIds.map(async (targetId) => {
      try {
        const probe = await controllerRef.current.probeTargetWorktree(targetId, abort.signal);
        return probe.eligibility === "eligible" ? targetId : undefined;
      } catch {
        return undefined;
      }
    })).then((results) => {
      if (!abort.signal.aborted) setPortableWorktreeTargetIds(new Set(results.filter((value): value is string => value !== undefined)));
    });
    return () => abort.abort();
  }, [portableImportRequest?.id, portableImportRequest?.owner, portableImportOwner?.key, portableWorktreeProbeTargetKey]);
  const layoutRouteSessionIdRef = useRef(state.route.kind === "session" ? state.route.sessionId : undefined);
  layoutRouteSessionIdRef.current = state.route.kind === "session" ? state.route.sessionId : undefined;
  const desktopLayoutResetAvailable = window.jokoDesktop?.capabilities.includes("layout.reset") === true;
  useEffect(() => {
    let retired = false;
    const resetView = (): void => {
      setSessionSplitLayout({});
      setFocusedSplitSessionId(layoutRouteSessionIdRef.current);
      if (auxiliaryApplicationWindow) setSessionWindowNavigation({ mode: "hidden", width: NAVIGATION_DEFAULT_WIDTH });
    };
    window.addEventListener(CLIENT_LAYOUT_RESET_EVENT, resetView);
    const synchronizeLayoutReset = (): void => {
      if (!retired) controllerRef.current.synchronizeLayoutReset();
    };
    const unsubscribe = desktopLayoutResetAvailable
      ? window.jokoDesktop?.layout?.onReset(synchronizeLayoutReset)
      : subscribeClientLayoutResetOccurrence(synchronizeLayoutReset);
    return () => {
      retired = true;
      window.removeEventListener(CLIENT_LAYOUT_RESET_EVENT, resetView);
      unsubscribe?.();
    };
  }, [auxiliaryApplicationWindow, desktopLayoutResetAvailable]);
  const sessionNotificationTrackerRef = useRef(new SessionNotificationTracker());
  const scheduleNotificationTrackerRef = useRef(new ScheduleNotificationTracker());
  const scheduleNotificationReadScopeRef = useRef<AbortController | undefined>(undefined);
  const notificationOwnerId = state.activeProfile?.serverId;
  const notificationProfileId = state.activeProfile?.id;
  const notificationDeviceId = state.activeProfile?.deviceId;
  const networkApi = controller.partnerNetwork;
  const networkOwnerActive = !state.sessionAccess && state.taskSource?.kind !== "joined" && !state.machineRouteHandoffPending;
  const [groupAttention, setGroupAttention] = useState<{ api: typeof networkApi; groups: readonly string[] }>();
  useEffect(() => {
    const desktop = window.jokoDesktop;
    const connectionGeneration = state.connectionGeneration;
    const notifications = desktop?.capabilities.includes("notifications.session") && state.preferences.sessionNotificationsEnabled;
    setGroupAttention(undefined);
    const status = desktop?.capabilities.includes("native.taskStatus") ? desktop.nativeTaskStatus : undefined;
    if (!desktop || auxiliaryApplicationWindow || !networkOwnerActive || !networkApi || !notificationProfileId || !notificationDeviceId
      || !notificationOwnerId || connectionGeneration === undefined || state.connectionState !== "connected"
      || !notifications && !status && !desktop.capabilities.includes("attention.badge")) return;
    const owner = { profileId: notificationProfileId, serverId: notificationOwnerId, deviceId: notificationDeviceId, connectionGeneration };
    const scope = new AbortController(), notices = new PartnerNetworkNotices();
    const current = () => !scope.signal.aborted && controllerRef.current.partnerNetwork === networkApi
      && networkNoticeMatches(controllerRef.current.state, owner);
    let nativeEnabled = false;
    const poll = () => notices.poll(networkApi, owner, scope.signal, {
      current,
      ...(status ? { native: { enabled: () => nativeEnabled, publish: rows => status.publishGroups(rows) } } : {}),
      enabled: () => !!notifications && controllerRef.current.state.preferences.sessionNotificationsEnabled,
      focusedGroup: () => {
        const { route } = controllerRef.current.state;
        return document.hasFocus() && document.visibilityState === "visible" && route.kind === "partners" ? route.groupId : undefined;
      },
      locale: () => controllerRef.current.state.effectiveLocale,
      badge: groups => setGroupAttention(previous => previous?.api === networkApi && previous.groups.length === groups.length
        && previous.groups.every((key, index) => groups[index] === key) ? previous : { api: networkApi, groups }),
      notify: value => desktop.notify(value)
    });
    const refresh = () => { void poll(); };
    let settingsReceived = false;
    const settings = (value: JokoDesktopNativeTaskStatusSettings) => {
      settingsReceived = true;
      if (!current() || nativeEnabled === value.enabled) return;
      nativeEnabled = value.enabled;
      notices.resetGroups();
      if (nativeEnabled) refresh();
    };
    const stopSettings = status?.onSettingsChanged(settings);
    void status?.getSettings().then(value => { if (!settingsReceived) settings(value); }).catch(() => undefined);
    const stopRefresh = status?.onProjectionRequested?.(() => {
      notices.resetGroups();
      if (nativeEnabled) refresh();
    });
    let focusRevision = 0;
    const stopFocus = status?.onAction(action => {
      if (!current() || !nativeEnabled || action.kind !== "focus" || !action.entryToken || !action.sessionId.startsWith("chat-group:")) return;
      const request = ++focusRevision;
      const revision = controllerRef.current.state.navigationRevision;
      const isCurrent = () => current() && nativeEnabled && request === focusRevision && revision === controllerRef.current.state.navigationRevision;
      void notices.focusGroup(networkApi, action.sessionId, action.entryToken, scope.signal).then(destination => {
        if (!isCurrent()) return;
        if (!destination) { refresh(); return; }
        controllerRef.current.navigate(desktopDeepLinkAppRoute(destination), {
          signal: scope.signal, exactHash: desktopDeepLinkRouteHash(destination), isCurrent
        });
      }).catch(() => { if (isCurrent()) refresh(); });
    });
    refresh();
    window.addEventListener("focus", refresh);
    const timer = window.setInterval(refresh, 5000);
    return () => {
      scope.abort(); window.clearInterval(timer); window.removeEventListener("focus", refresh);
      stopSettings?.(); stopRefresh?.(); stopFocus?.();
      if (status && nativeEnabled) void status.publishGroups([]).catch(() => undefined);
    };
  }, [networkApi, networkOwnerActive, auxiliaryApplicationWindow, notificationProfileId, notificationOwnerId, notificationDeviceId,
    state.connectionGeneration, state.connectionState, state.preferences.sessionNotificationsEnabled]);
  const attentionBadgeProjectionRef = useRef<ReadonlyMap<string, SessionAttentionBadgeKey>>(new Map());
  const attentionBadgeSyncRef = useRef<Promise<void>>(Promise.resolve());
  useEffect(() => {
    const desktop = window.jokoDesktop;
    const enabled = !auxiliaryApplicationWindow && state.connectionState === "connected" &&
      state.snapshot.revision !== 0n && desktop?.capabilities.includes("attention.badge") === true;
    const delta = reconcileSessionAttentionBadgeProjection(
      attentionBadgeProjectionRef.current,
      enabled ? notificationOwnerId : undefined,
      enabled ? state.snapshot.sessions : [],
      enabled && groupAttention && groupAttention.api === networkApi ? groupAttention.groups : []
    );
    attentionBadgeProjectionRef.current = delta.next;
    if (desktop === undefined || delta.clears.length + delta.marks.length === 0) return;
    attentionBadgeSyncRef.current = attentionBadgeSyncRef.current.then(async () => {
      for (const key of delta.clears) {
        await desktop.attention.clear(key).catch(() => undefined);
      }
      for (const key of delta.marks) {
        await desktop.attention.mark(key).catch(() => undefined);
      }
    });
  }, [
    notificationOwnerId,
    groupAttention, networkApi,
    auxiliaryApplicationWindow,
    state.connectionState,
    state.snapshot.revision,
    state.snapshot.sessions
  ]);
  useEffect(() => () => {
    const desktop = window.jokoDesktop;
    const projected = [...attentionBadgeProjectionRef.current.values()];
    attentionBadgeProjectionRef.current = new Map();
    if (desktop === undefined || projected.length === 0) return;
    attentionBadgeSyncRef.current = attentionBadgeSyncRef.current.then(async () => {
      for (const key of projected) await desktop.attention.clear(key).catch(() => undefined);
    });
  }, []);
  useEffect(() => {
    const scope = new AbortController();
    scheduleNotificationReadScopeRef.current = scope;
    return () => scope.abort();
  }, [auxiliaryApplicationWindow, notificationOwnerId, notificationProfileId, state.connectionGeneration,
    state.connectionState, state.preferences.sessionNotificationsEnabled]);
  useEffect(() => {
    const tracker = sessionNotificationTrackerRef.current;
    if (
      auxiliaryApplicationWindow
      ||
      notificationOwnerId === undefined
      || state.connectionState !== "connected"
      || state.snapshot.revision === 0n
    ) {
      tracker.reset();
      scheduleNotificationTrackerRef.current.reset();
      return;
    }
    const mutedProjects = new Set(state.snapshot.targets.filter(target => target.projectNotificationsMuted).map(target => target.id));
    const scheduleObservation = scheduleNotificationTrackerRef.current.observe(
      notificationOwnerId,
      state.snapshot.schedules,
      (sessionId, targetId) => {
        const session = state.snapshot.sessions.find(row => row.id === sessionId);
        const projectId = session ? session.projectId : targetId;
        return projectId !== undefined && mutedProjects.has(projectId);
      }
    );
    const notifications = [
      ...scheduleObservation.notifications,
      ...tracker.observe(notificationOwnerId, state.snapshot.sessions, mutedProjects)
        .filter((notification) => !scheduleObservation.attentionOwnedSessionIds.has(notification.sessionId))
    ];
    const desktop = window.jokoDesktop;
    if (notifications.length === 0 || !shouldDispatchSessionNotifications({
      enabled: state.preferences.sessionNotificationsEnabled,
      desktopAvailable: desktop?.capabilities.includes("notifications.session") === true,
      windowFocused: document.hasFocus()
    }) || desktop === undefined) return;
    for (const notification of notifications) {
      if (notification.sessionId !== undefined && isSessionNotificationMuted(notificationOwnerId, notification.sessionId)) continue;
      const title = projectDesktopNotificationTitle(notification.title, t("session.unnamed"));
      const body = notification.kind === "done"
        ? t("desktop.sessionNotification.done")
        : notification.kind === "awaiting"
          ? t("desktop.sessionNotification.awaiting")
          : t("desktop.sessionNotification.error");
      const send = () => desktop.notify({
        title,
        body,
        ...(notification.sessionId === undefined || notificationProfileId === undefined ? {} : {
          navigation: {
            kind: "session" as const,
            profileId: notificationProfileId,
            sessionId: notification.sessionId
          }
        })
      }).catch(() => undefined);
      const history = "failureHistory" in notification ? notification.failureHistory : undefined;
      const scope = scheduleNotificationReadScopeRef.current;
      if (history === undefined || scope === undefined) {
        void send();
        continue;
      }
      const readPage = (token: string) => controllerRef.current.listScheduleRunHistory(history.scheduleId, token, 100);
      void hasUnrecoveredScheduleFailure(history.run, readPage, scope.signal).catch(() => false).then(repeated => {
        const current = controllerRef.current.state;
        if (repeated || scope.signal.aborted || current.connectionGeneration !== state.connectionGeneration ||
          current.activeProfile?.id !== notificationProfileId || current.activeProfile?.serverId !== notificationOwnerId ||
          current.connectionState !== "connected" || !current.preferences.sessionNotificationsEnabled || document.hasFocus()) return;
        void send();
      });
    }
  }, [
    notificationOwnerId,
    notificationProfileId,
    state.connectionGeneration,
    state.connectionState,
    state.preferences.sessionNotificationsEnabled,
    state.snapshot.revision,
    state.snapshot.schedules,
    state.snapshot.sessions,
    state.snapshot.targets,
    auxiliaryApplicationWindow,
    t
  ]);
  const applicationMenuTargetRef = useRef<DesktopApplicationMenuActionTarget | undefined>(undefined);
  const applicationMenuCommandQueue = useMemo(() => {
    const target = (): DesktopApplicationMenuActionTarget => {
      const current = applicationMenuTargetRef.current;
      if (current === undefined) throw new Error("Desktop application-menu target is not ready.");
      return current;
    };
    return createDesktopApplicationMenuCommandQueue({
      getPreferences: () => target().preferences,
      openAbout: () => target().openAbout(),
      openHelp: () => target().openHelp(),
      openNewSession: () => target().openNewSession(),
      openSettings: () => target().openSettings(),
      openTaskStatusSettings: () => target().openTaskStatusSettings(),
      checkForUpdates: () => target().checkForUpdates(),
      setNavigationOpen: (open) => target().setNavigationOpen(open),
      changeWindowZoom: (intent) => target().changeWindowZoom(intent),
      onError: (error) => target().onError(error)
    });
  }, []);

  useEffect(() => {
    if (!state.ready) return;
    void window.jokoDesktop?.selectionContextMenu?.setLocale(state.effectiveLocale).catch(() => undefined);
  }, [state.effectiveLocale, state.ready]);

  const applicationMenuNoticeId = applicationMenuNotice?.id;
  useEffect(() => {
    if (applicationMenuNoticeId === undefined) return;
    const timeout = window.setTimeout(() => {
      setApplicationMenuNotice((current) => current?.id === applicationMenuNoticeId ? undefined : current);
    }, 5_000);
    return () => window.clearTimeout(timeout);
  }, [applicationMenuNoticeId]);

  const runAction = useCallback<RunAction>((key, action) => {
    const flight = ++actionFlightRef.current;
    setActionError(undefined);
    setBusyAction(key);
    void action().catch((error: unknown) => {
      if (actionFlightRef.current === flight) setActionError(messageOf(error, t("error.unexpected")));
    }).finally(() => {
      if (actionFlightRef.current === flight) setBusyAction(undefined);
    });
  }, [t]);
  const runSidebarScheduleAction = useCallback(async (action: () => Promise<void>): Promise<void> => {
    setActionError(undefined);
    try {
      await action();
    } catch (error) {
      setActionError(messageOf(error, t("error.unexpected")));
      throw error;
    }
  }, [t]);
  const openPortableSessionImportFile = useCallback((file: File): void => {
    const owner = portableImportOwnerRef.current;
    if (portableImportTargets.length === 0 || owner === undefined) {
      setActionError(t("portable.importFailed"));
      return;
    }
    setActionError(undefined);
    setPortableImportRequest({ id: ++portableImportRequestIdRef.current, file, owner });
  }, [portableImportTargets.length, t]);
  const choosePortableSessionImport = useCallback(async (): Promise<void> => {
    const owner = portableImportOwnerRef.current;
    if (portableImportTargets.length === 0 || owner === undefined) {
      setActionError(t("portable.importFailed"));
      return;
    }
    setActionError(undefined);
    const desktop = window.jokoDesktop;
    if (desktop === undefined) {
      setPortableImportRequest({ id: ++portableImportRequestIdRef.current, owner });
      return;
    }
    try {
      const selected = await desktop.choosePortableSessionFile();
      if (selected !== undefined && portableImportOwnerRef.current === owner) openPortableSessionImportFile(browserFileFromDesktopFile(selected));
    } catch (error) {
      if (portableImportOwnerRef.current === owner) setActionError(messageOf(error, t("portable.importFailed")));
    }
  }, [openPortableSessionImportFile, portableImportTargets.length, t]);
  const desktopDeepLinkDeliveryOrderRef = useRef(new DesktopDeepLinkDeliveryOrder());
  const desktopDeepLinkRendererOccurrenceRef = useRef<object | undefined>(undefined);
  const projectLocation = useProjectLocation(controllerRef, () => {
    if (navigationMode !== "expanded") setNavigationMode("expanded");
  }, () => setActionError(t("timeline.referenceUnavailable")));
  const [publicLinkDelivery, setPublicLinkDelivery] = useState<{
    delivery: JokoDesktopDeepLinkDelivery; link: string; signal: AbortSignal; rendererOccurrence: object;
  }>();
  useEffect(() => {
    if (!publicLinkDelivery || !state.ready || state.connectionState === "connecting") return;
    const { delivery, link, signal, rendererOccurrence } = publicLinkDelivery;
    setPublicLinkDelivery(undefined);
    const current = () => !signal.aborted && desktopDeepLinkRendererOccurrenceRef.current === rendererOccurrence;
    if (!current()) return;
    const open = controllerRef.current.openConversationLink;
    void (async () => {
      try {
        if (delivery.navigation.kind === "projectLink") await projectLocation.locate(link, signal);
        else {
          if (!open) throw new Error();
          await open(link, false, signal);
        }
      } catch {
        if (current()) setActionError(t("timeline.referenceUnavailable"));
      } finally {
        if (current()) void window.jokoDesktop?.deepLinks?.acknowledge({
          documentOccurrence: delivery.documentOccurrence, deliveryOccurrence: delivery.deliveryOccurrence
        }).catch(() => undefined);
      }
    })();
  }, [publicLinkDelivery, state.ready, state.connectionState, t]);
  useEffect(() => {
    if (auxiliaryApplicationWindow) return;
    const api = window.jokoDesktop?.deepLinks;
    if (api === undefined) return;
    let active = true;
    const navigate = (
      delivery: JokoDesktopDeepLinkDelivery,
      navigation: JokoDesktopDeepLinkNavigation,
      rendererOccurrence: object,
      signal: AbortSignal
    ): void => {
      if (navigation.kind === 'deviceApproval') {
        try { setDeviceReview(parseDeviceAuthorizationReview(navigation.link)); setDeviceInvitation(undefined); } catch { /* Malformed links never change trust. */ }
        void api.acknowledge({ documentOccurrence: delivery.documentOccurrence, deliveryOccurrence: delivery.deliveryOccurrence }).catch(() => undefined);
        return;
      }
      if (navigation.kind === 'deviceInvitation') {
        setDeviceReview(undefined);
        setDeviceInvitation(navigation.invitation);
        void api.acknowledge({ documentOccurrence: delivery.documentOccurrence, deliveryOccurrence: delivery.deliveryOccurrence }).catch(() => undefined);
        return;
      }
      if (navigation.kind === "portable") {
        setDeviceReview(undefined);
        setActionError(undefined);
        const requestId = ++portableImportRequestIdRef.current;
        setPendingDesktopDeepLinkDelivery({ kind: "portable", delivery, requestId, rendererOccurrence });
        setPortableImportRequest({
          id: requestId,
          ...(portableImportOwnerRef.current === undefined ? {} : { owner: portableImportOwnerRef.current }),
          ...(navigation.file === undefined ? {} : { file: browserFileFromDesktopFile(navigation.file) })
        });
        return;
      }
      setDeviceReview(undefined);
      setPortableImportRequest(undefined);
      if (navigation.kind === "networkMessageLink" || navigation.kind === "projectLink") {
        setPendingDesktopDeepLinkDelivery(undefined);
        setPublicLinkDelivery({ delivery, link: navigation.link, rendererOccurrence, signal });
        return;
      }
      const driver = navigation.kind === "settings" ? navigation.driver : undefined;
      const group = navigation.kind === "groupMessage" ? navigation : undefined;
      if (driver && !driverNoticeMatches(controllerRef.current.state, driver)
        || group && !networkNoticeMatches(controllerRef.current.state, group)) {
        void api.acknowledge({ documentOccurrence: delivery.documentOccurrence, deliveryOccurrence: delivery.deliveryOccurrence }).catch(() => undefined);
        return;
      }
      const expectedHash = desktopDeepLinkRouteHash(navigation);
      const route = desktopDeepLinkAppRoute(navigation);
      const sourceNavigationRevision = controllerRef.current.state.navigationRevision ?? 0;
      const isCurrent = (): boolean => active && !signal.aborted
        && desktopDeepLinkRendererOccurrenceRef.current === rendererOccurrence
        && (!driver || driverNoticeMatches(controllerRef.current.state, driver))
        && (!group || networkNoticeMatches(controllerRef.current.state, group))
        && (controllerRef.current.state.navigationRevision ?? 0) === sourceNavigationRevision;
      setPendingDesktopDeepLinkDelivery({
        kind: "route",
        delivery,
        navigation,
        expectedHash,
        sourceNavigationRevision,
        rendererOccurrence
      });
      controllerRef.current.navigate(route, {
        exactHash: expectedHash,
        signal,
        isCurrent,
        onWorkspaceLeaveCancel: () => {
          if (!isCurrent()) return;
          setPendingDesktopDeepLinkDelivery((current) => current?.rendererOccurrence === rendererOccurrence ? undefined : current);
          void api.acknowledge({ documentOccurrence: delivery.documentOccurrence, deliveryOccurrence: delivery.deliveryOccurrence }).catch(() => undefined);
        }
      });
    };
    const deliver = (delivery: JokoDesktopDeepLinkDelivery): void => {
      if (!active) return;
      const navigation = desktopDeepLinkDeliveryOrderRef.current.accept(delivery);
      if (navigation === undefined) return;
      desktopDeepLinkRequestAbortRef.current?.abort();
      const requestAbort = new AbortController();
      desktopDeepLinkRequestAbortRef.current = requestAbort;
      const rendererOccurrence = Object.freeze({});
      desktopDeepLinkRendererOccurrenceRef.current = rendererOccurrence;
      navigate(delivery, navigation, rendererOccurrence, requestAbort.signal);
    };
    const unsubscribe = api.onNavigate(deliver);
    void api.takePending().then((delivery) => {
      if (delivery !== undefined) deliver(delivery);
    }).catch(() => undefined);
    return () => {
      active = false;
      desktopDeepLinkRequestAbortRef.current?.abort();
      desktopDeepLinkRequestAbortRef.current = undefined;
      desktopDeepLinkRendererOccurrenceRef.current = undefined;
      unsubscribe();
    };
  }, [auxiliaryApplicationWindow]);
  const describeSubmissionError = useCallback((error: unknown) => messageOf(error, t("error.unexpected")), [t]);
  const observeFirstInputAcceptance = useCallback((acceptance: FirstInputAcceptance, owner: NewSessionAcceptanceOwner): void => {
    if (acceptance.kind !== "objectiveDialog") return;
    const current = controllerRef.current.state;
    const profile = current.activeProfile;
    const connectionGeneration = current.connectionGeneration;
    if (current.connectionState !== "connected" || profile === undefined || connectionGeneration === undefined
      || profile.serverId !== owner.serverId || profile.id !== owner.profileId
      || connectionGeneration !== owner.connectionGeneration) return;
    setObjectiveDialogHandoff({
      id: acceptance.requestId,
      serverId: owner.serverId,
      profileId: owner.profileId,
      origin: profile.origin,
      connectionGeneration: owner.connectionGeneration,
      sessionId: acceptance.sessionId,
      sessionGeneration: acceptance.sessionGeneration,
      expectedDraft: acceptance.expectedDraft,
      acceptedNavigationRevision: current.navigationRevision ?? 0
    });
  }, []);
  const submitNewSession = useNewSessionSubmission(controller, setActionError, setBusyAction, describeSubmissionError, observeFirstInputAcceptance);

  const activeSession = useMemo(() => {
    if (state.route.kind !== "session" && state.route.kind !== "files") return undefined;
    if (state.connectionState === "connecting") return undefined;
    if (state.route.kind === "session" && state.route.profileId !== undefined
      && state.route.profileId !== state.activeProfile?.id) return undefined;
    if (state.route.kind === "session" && state.route.serverId !== undefined
      && state.route.serverId !== state.activeProfile?.serverId) return undefined;
    const sessionId = state.route.sessionId;
    if (sessionId !== undefined) return sessionForTaskRoute(state, sessionId);
    return state.snapshot.sessions.filter(ordinaryActiveTask).sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt)[0];
  }, [state]);
  const activeTaskPaneScope = activeSession !== undefined && state.activeProfile !== undefined
    ? JSON.stringify([state.route.kind, state.activeProfile.serverId, state.activeProfile.id, state.connectionGeneration,
      state.snapshot.generation.toString(), activeSession.id, activeSession.generation.toString()]) : undefined;
  const dropPartnerInSplit = usePartnerSplitDrop(controller, activeTaskPaneScope, sessionSplitLayout);
  const filesChatScope = state.route.kind === "files" ? activeTaskPaneScope : undefined;
  const visibleFilesChatRef = useRef<string | undefined>(undefined);
  const [visibleFilesChat, setVisibleFilesChat] = useState<string>();
  const onFilesChatVisibilityChange = useCallback((visible: boolean): void => {
    if (filesChatScope === undefined) return;
    if (visible) visibleFilesChatRef.current = filesChatScope;
    else if (visibleFilesChatRef.current === filesChatScope) visibleFilesChatRef.current = undefined;
    setVisibleFilesChat(visibleFilesChatRef.current);
  }, [filesChatScope]);
  const activeChatExposed = state.route.kind !== "files" || (filesChatScope !== undefined && visibleFilesChat === filesChatScope);
  const [visibleSplitTasks, setVisibleSplitTasks] = useState<{ readonly scope: string; readonly sessionIds: readonly string[] }>();
  const onSplitVisibleSessionIdsChange = useCallback((sessionIds: readonly string[] | undefined): void => {
    if (activeTaskPaneScope === undefined) return;
    setVisibleSplitTasks(current => {
      if (sessionIds === undefined) return current?.scope === activeTaskPaneScope ? undefined : current;
      if (current?.scope === activeTaskPaneScope && current.sessionIds.length === sessionIds.length
        && current.sessionIds.every((id, index) => id === sessionIds[index])) return current;
      return { scope: activeTaskPaneScope, sessionIds };
    });
  }, [activeTaskPaneScope]);
  const backgroundTaskRoute = state.route.kind === "session" && state.route.backgroundExtensionId !== undefined;
  const directedBackgroundTask = backgroundTaskRoute && activeSession?.hidden === true;
  const backgroundTaskPending = backgroundTaskRoute && state.route.kind === "session"
    && state.activeProfile?.id === state.route.profileId && state.connectionState === "connected"
    && extensionBackgroundTaskForRoute(state) === undefined;
  const explicitSessionOwnerPending = state.route.kind === "session"
    && !backgroundTaskRoute
    && state.route.sessionId !== undefined
    && (state.route.profileId !== undefined || state.route.serverId !== undefined)
    && state.error === undefined
    && (state.route.profileId !== undefined && state.route.profileId !== state.activeProfile?.id
      || state.route.serverId !== undefined && state.route.serverId !== state.activeProfile?.serverId
      || state.connectionState !== "connected");
  useEffect(() => {
    setObjectiveDialogHandoff((request) => {
      if (request === undefined) return undefined;
      const profile = state.activeProfile;
      if (state.connectionState !== "connected" || profile === undefined
        || request.serverId !== profile.serverId || request.profileId !== profile.id || request.origin !== profile.origin
        || request.connectionGeneration !== state.connectionGeneration) return undefined;
      if (state.route.kind === "session" || state.route.kind === "files") {
        if (state.route.sessionId !== undefined && state.route.sessionId !== request.sessionId) return undefined;
        const ownedSession = state.snapshot.sessions.find((candidate) => candidate.id === request.sessionId);
        if (ownedSession !== undefined && ownedSession.generation !== request.sessionGeneration) return undefined;
        return request;
      }
      if (state.route.kind === "newSession"
        && (state.navigationRevision ?? 0) === request.acceptedNavigationRevision) return request;
      return undefined;
    });
  }, [
    state.activeProfile,
    state.connectionGeneration,
    state.connectionState,
    state.navigationRevision,
    state.route,
    state.snapshot.sessions
  ]);
  const runtimeSessionOwner = JSON.stringify([state.activeProfile?.id, state.activeProfile?.serverId, state.connectionGeneration]);
  const lastRuntimeSessionOwnerRef = useRef(runtimeSessionOwner);
  const lastRuntimeSessionIdRef = useRef<string | undefined>(undefined);
  if (lastRuntimeSessionOwnerRef.current !== runtimeSessionOwner) {
    lastRuntimeSessionOwnerRef.current = runtimeSessionOwner;
    lastRuntimeSessionIdRef.current = undefined;
  }
  if (activeSession !== undefined && state.connectionState === "connected") lastRuntimeSessionIdRef.current = activeSession.id;
  else if (lastRuntimeSessionIdRef.current !== undefined
    && !state.snapshot.sessions.some((session) => session.id === lastRuntimeSessionIdRef.current)) {
    lastRuntimeSessionIdRef.current = undefined;
  }
  const visibleTaskPaneSessionIds = useMemo(() => {
    if (state.route.kind !== "session" && state.route.kind !== "files") return [];
    if (state.route.kind === "session" && sessionSplitLayout.root !== undefined && activeSession?.archived !== true && !directedBackgroundTask) {
      return visibleSplitTasks !== undefined && visibleSplitTasks.scope === activeTaskPaneScope ? visibleSplitTasks.sessionIds : [];
    }
    return Object.freeze(activeSession === undefined || !activeChatExposed ? [] : [activeSession.id]);
  }, [activeChatExposed, activeSession, activeTaskPaneScope, directedBackgroundTask, sessionSplitLayout.root, state.route.kind, visibleSplitTasks]);
  const sidebarSnapshot = useMemo(() => {
    const sessions = applySessionProjectOverrides(state.snapshot.sessions, sessionProjectOverrides);
    return sessions === state.snapshot.sessions ? state.snapshot : { ...state.snapshot, sessions };
  }, [sessionProjectOverrides, state.snapshot]);
  const [dedicatedHardwareSidebarOrder, setDedicatedHardwareSidebarOrder] = useState<readonly string[]>([]);
  useLayoutEffect(() => {
    const next = auxiliaryApplicationWindow ? [] : visibleDedicatedHardwareTaskOrder(document);
    setDedicatedHardwareSidebarOrder((current) => current.length === next.length
      && current.every((id, index) => id === next[index]) ? current : next);
  });
  const dedicatedHardwareTaskCatalog = useMemo<DedicatedHardwareTaskCatalog | undefined>(() => {
    const profile = state.activeProfile;
    if (dedicatedHardwareBridge === undefined || auxiliaryApplicationWindow || profile === undefined) return undefined;
    try {
      return createDedicatedHardwareTaskCatalog({
        profileId: profile.id,
        serverId: profile.serverId,
        connectionGeneration: state.snapshot.generation,
        snapshotRevision: state.snapshot.revision,
        sessions: state.ready && state.connectionState === "connected" ? state.snapshot.sessions : [],
        interactions: state.ready && state.connectionState === "connected" ? state.snapshot.interactions : [],
        sidebarSessionIds: dedicatedHardwareSidebarOrder,
        ...(activeSession === undefined ? {} : { viewedSessionId: activeSession.id })
      });
    } catch {
      return undefined;
    }
  }, [
    activeSession?.id,
    auxiliaryApplicationWindow,
    dedicatedHardwareBridge,
    dedicatedHardwareSidebarOrder,
    state.activeProfile,
    state.connectionState,
    state.ready,
    state.snapshot.generation,
    state.snapshot.revision,
    state.snapshot.sessions,
    state.snapshot.interactions
  ]);
  const dedicatedHardwareControllerRef = useRef(controller);
  dedicatedHardwareControllerRef.current = controller;
  const dedicatedHardwareCollaborationSource = useMemo<DedicatedHardwareCollaborationSource>(() => ({
    get state() { return dedicatedHardwareControllerRef.current.state; },
    listCollaborationGoals: (...parameters) => dedicatedHardwareControllerRef.current.listCollaborationGoals(...parameters),
    getCollaborationGoal: (...parameters) => dedicatedHardwareControllerRef.current.getCollaborationGoal(...parameters)
  }), [state.activeProfile?.id, state.activeProfile?.serverId, state.connectionGeneration, state.snapshot.generation]);
  const dedicatedHardwareActivityCatalog = useDedicatedHardwareCollaborationCatalog(dedicatedHardwareCollaborationSource, dedicatedHardwareTaskCatalog);
  useDedicatedHardwareTaskCatalogPublisher(dedicatedHardwareBridge, dedicatedHardwareActivityCatalog);
  useEffect(() => {
    setSessionProjectOverrides((current) => reconcileSessionProjectOverrides(current, state.snapshot.sessions));
  }, [state.snapshot.sessions]);
  const placementOwnerId = state.activeProfile?.serverId;
  const placementOwnerIdRef = useRef<string | undefined>(placementOwnerId);
  const sessionsSnapshotRef = useRef(state.snapshot.sessions);
  sessionsSnapshotRef.current = state.snapshot.sessions;
  const pendingRunningMovesRef = useRef(pendingRunningMoves);
  pendingRunningMovesRef.current = pendingRunningMoves;
  const runningMoveTimersRef = useRef(new Map<string, { readonly timer: ReturnType<typeof setTimeout>; readonly retryCount: number }>());
  const stoppedRunningMoveMembersRef = useRef(new Map<string, Set<string>>());
  const executeMoveTaskToProjectRef = useRef<((
    authoritative: SessionView,
    placement: SessionProjectNavigationPlacement,
    destinationName?: string,
    fromPending?: PendingRunningTaskMove
  ) => void) | undefined>(undefined);
  useEffect(() => () => {
    for (const scheduled of runningMoveTimersRef.current.values()) clearTimeout(scheduled.timer);
    runningMoveTimersRef.current.clear();
    stoppedRunningMoveMembersRef.current.clear();
  }, []);
  useEffect(() => {
    if (placementOwnerIdRef.current === placementOwnerId) return;
    placementOwnerIdRef.current = placementOwnerId;
    for (const scheduled of runningMoveTimersRef.current.values()) clearTimeout(scheduled.timer);
    runningMoveTimersRef.current.clear();
    stoppedRunningMoveMembersRef.current.clear();
    setSessionProjectOverrides(new Map());
    setMovingSessionProjectIds(new Set());
    setRunningMoveDialog(undefined);
    setPendingRunningMoves(new Map());
    runningMoveRequestSeqRef.current += 1;
  }, [placementOwnerId]);
  useEffect(() => {
    for (const [sessionId, scheduled] of runningMoveTimersRef.current) {
      if (!pendingRunningMoves.has(sessionId)) {
        clearTimeout(scheduled.timer);
        runningMoveTimersRef.current.delete(sessionId);
      }
    }
    for (const sessionId of stoppedRunningMoveMembersRef.current.keys()) {
      if (!pendingRunningMoves.has(sessionId)) stoppedRunningMoveMembersRef.current.delete(sessionId);
    }
    if (pendingRunningMoves.size === 0) return;
    const cancelScheduled = (sessionId: string): void => {
      const existing = runningMoveTimersRef.current.get(sessionId);
      if (existing !== undefined) {
        clearTimeout(existing.timer);
        runningMoveTimersRef.current.delete(sessionId);
      }
    };
    const toRemove: string[] = [];
    const toResetRetries: PendingRunningTaskMove[] = [];
    for (const pending of pendingRunningMoves.values()) {
      if (pending.owner !== placementOwnerId) {
        cancelScheduled(pending.sessionId);
        toRemove.push(pending.sessionId);
        continue;
      }
      const outcome = resolvePendingRunningTaskMove(pending, state.snapshot.sessions);
      if (outcome === "cancel") {
        cancelScheduled(pending.sessionId);
        toRemove.push(pending.sessionId);
      } else if (outcome === "wait") {
        cancelScheduled(pending.sessionId);
        if ((pending.retryCount ?? 0) > 0) toResetRetries.push({ ...pending, retryCount: 0 });
        if (pending.mode === "stopNow") {
          const targetSession = state.snapshot.sessions.find((candidate) => candidate.id === pending.sessionId);
          if (targetSession !== undefined) {
            let stopped = stoppedRunningMoveMembersRef.current.get(pending.sessionId);
            if (stopped === undefined) {
              stopped = new Set<string>();
              stoppedRunningMoveMembersRef.current.set(pending.sessionId, stopped);
            }
            for (const member of busyTeamSessionsForMove(targetSession, pending.teamSessionIds, state.snapshot.sessions)) {
              if (stopped.has(member.id)) continue;
              stopped.add(member.id);
              void controller.pauseQueue(member.id, "moving task").catch(() => undefined);
              if (member.activeRunId !== undefined) void controller.abort(member.activeRunId).catch(() => undefined);
            }
          }
        }
      } else if (outcome === "dispatch") {
        if (movingSessionProjectIdsRef.current.has(pending.sessionId)) continue;
        const retryCount = pending.retryCount ?? 0;
        const scheduled = runningMoveTimersRef.current.get(pending.sessionId);
        if (scheduled !== undefined && scheduled.retryCount === retryCount) continue;
        cancelScheduled(pending.sessionId);
        const timer = setTimeout(() => {
          runningMoveTimersRef.current.delete(pending.sessionId);
          const latestPending = pendingRunningMovesRef.current.get(pending.sessionId);
          if (latestPending === undefined || latestPending.owner !== placementOwnerIdRef.current) return;
          const latestOutcome = resolvePendingRunningTaskMove(latestPending, sessionsSnapshotRef.current);
          if (latestOutcome === "cancel") {
            setPendingRunningMoves((current) => {
              if (!current.has(latestPending.sessionId)) return current;
              const next = new Map(current);
              next.delete(latestPending.sessionId);
              return next;
            });
            return;
          }
          if (latestOutcome === "wait" || movingSessionProjectIdsRef.current.has(latestPending.sessionId)) return;
          const targetSession = sessionsSnapshotRef.current.find((candidate) => candidate.id === latestPending.sessionId);
          if (targetSession === undefined) return;
          executeMoveTaskToProjectRef.current?.(targetSession, latestPending.placement, latestPending.destinationName, latestPending);
        }, runningTaskMoveDelayMs(pending));
        runningMoveTimersRef.current.set(pending.sessionId, { timer, retryCount });
      }
    }
    if (toRemove.length > 0 || toResetRetries.length > 0) {
      setPendingRunningMoves((current) => {
        const next = new Map(current);
        for (const id of toRemove) next.delete(id);
        for (const updated of toResetRetries) {
          if (next.has(updated.sessionId)) next.set(updated.sessionId, updated);
        }
        return next;
      });
    }
  }, [controller, pendingRunningMoves, placementOwnerId, state.snapshot.sessions]);
  const splitOwnerId = state.activeProfile?.serverId;
  const splitOwnerRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (splitOwnerId === undefined || splitOwnerRef.current === splitOwnerId) return;
    splitOwnerRef.current = splitOwnerId;
    const layout = readSessionSplitLayout(splitOwnerId, !auxiliaryApplicationWindow);
    setSessionSplitLayout(layout);
    setConversationNames(new Map());
    setFocusedSplitSessionId(activeSession?.id ?? sessionSplitSessionIds(layout)[0]);
  }, [activeSession?.id, auxiliaryApplicationWindow, splitOwnerId]);
  const commitSessionSplitLayout = useCallback((layout: SessionSplitLayout): void => {
    setSessionSplitLayout(layout);
    const retained = new Set(sessionSplitPanes(layout.root).filter(pane => pane.conversation).map(pane => pane.key));
    setConversationNames(names => names.size ? new Map([...names].filter(([key]) => retained.has(key))) : names);
    if (splitOwnerId !== undefined) writeSessionSplitLayout(splitOwnerId, layout, !auxiliaryApplicationWindow);
  }, [auxiliaryApplicationWindow, splitOwnerId]);
  useEffect(() => {
    if (splitMessageForks.length === 0) return;
    const panes = sessionSplitPanes(sessionSplitLayout.root);
    const settled = new Set<SplitMessageFork>();
    for (const fork of splitMessageForks) {
      if (!fork.isCurrent() || !panes.some((pane) => pane.key === fork.paneKey && pane.sessionId === fork.sourceSessionId)) {
        settled.add(fork);
        continue;
      }
      // The durable Operation can finish before the connected catalog shows its child.
      const child = state.snapshot.sessions.find((session) => session.id === fork.sessionId);
      if (child === undefined) continue;
      settled.add(fork);
      const origin = child.derivationOrigin;
      if (child.archived || child.state === "closed" || origin?.kind !== "fork" || origin.sideChat === true
        || origin.sourceSessionId !== fork.sourceSessionId || origin.sourceMessageId !== fork.sourceMessageId
        || origin.sourceEventId !== fork.sourceEventId) continue;
      const next = replaceSessionSplit(sessionSplitLayout, fork.sourceSessionId, child.id);
      if (next === sessionSplitLayout) continue;
      commitSessionSplitLayout(next);
      setFocusedSplitSessionId(child.id);
      controller.navigate({ kind: "session", sessionId: child.id });
      break;
    }
    if (settled.size > 0) setSplitMessageForks((current) => current.filter((fork) => !settled.has(fork)));
  }, [commitSessionSplitLayout, controller, sessionSplitLayout, splitMessageForks, state.snapshot.sessions]);
  useEffect(() => {
    if (splitOwnerId === undefined || state.connectionState !== "connected" || state.snapshot.revision === 0n
      || state.machineRouteHandoffPending || controller.isMachineRouteHandoffPending?.()) return;
    const activeIds = new Set(state.snapshot.sessions.filter((session) => !session.archived).map((session) => session.id));
    const knownIds = new Set(state.snapshot.sessions.map((session) => session.id));
    let next = reconcileSessionSplit(sessionSplitLayout, activeIds);
    const localSource = state.activeProfile && partnerSourceKey(state.activeProfile);
    for (const pane of sessionSplitPanes(next.root)) {
      const target = pane.conversation;
      const correctSource = target?.kind === "remote"
        ? target.source !== localSource && state.profiles.some(profile => partnerSourceKey(profile) === target.source)
        : target?.source === localSource;
      if (target && (!correctSource || knownIds.has(splitPaneId(pane)))) {
        next = removeSessionSplit(next, splitPaneId(pane));
      }
    }
    if (next !== sessionSplitLayout) commitSessionSplitLayout(next);
    const routeSessionId = state.route.kind === "session" ? state.route.sessionId : undefined;
    const focusedExists = focusedSplitSessionId === undefined || activeIds.has(focusedSplitSessionId)
      || sessionSplitPanes(next.root).some(pane => pane.conversation && splitPaneId(pane) === focusedSplitSessionId);
    const routeExists = routeSessionId === undefined || backgroundTaskRoute || knownIds.has(routeSessionId);
    if (focusedExists && routeExists) return;
    const replacement = sessionSplitPanes(sessionSplitLayout.root)
      .find((pane) => pane.sessionId !== undefined && activeIds.has(pane.sessionId))?.sessionId;
    setFocusedSplitSessionId(replacement);
    // Let an active deletion settle its original sidebar order before the
    // ordinary missing-task redirect chooses the first available task.
    if (routeSessionId && selectionFlight?.deleting?.has(routeSessionId)
      && selectionFlight.owner === connectionOwner && selectionFlight.navigationRevision === state.navigationRevision) return;
    if (!routeExists) {
      const expectedNavigationRevision = state.navigationRevision;
      controller.navigate(replacement === undefined
        ? { kind: "session" }
        : { kind: "session", sessionId: replacement }, {
        isCurrent: () => !controllerRef.current.isMachineRouteHandoffPending?.()
          && controllerRef.current.state.navigationRevision === expectedNavigationRevision
      });
    }
  }, [
    backgroundTaskRoute,
    commitSessionSplitLayout,
    connectionOwner,
    controller,
    focusedSplitSessionId,
    selectionFlight,
    sessionSplitLayout,
    splitOwnerId,
    state.connectionState,
    state.machineRouteHandoffPending,
    state.navigationRevision,
    state.route,
    state.snapshot.revision,
    state.snapshot.sessions
  ]);
  const lastSplitRouteSessionIdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (state.route.kind !== "session" || activeSession === undefined) {
      lastSplitRouteSessionIdRef.current = undefined;
      return;
    }
    if (activeSession.archived || directedBackgroundTask) {
      lastSplitRouteSessionIdRef.current = undefined;
      return;
    }
    const routeChanged = lastSplitRouteSessionIdRef.current !== activeSession.id;
    lastSplitRouteSessionIdRef.current = activeSession.id;
    if (sessionSplitLayout.root === undefined) return;
    const panes = sessionSplitPanes(sessionSplitLayout.root);
    if (panes.some((pane) => pane.sessionId === activeSession.id)) {
      if (routeChanged || !panes.some(pane => splitPaneId(pane) === focusedSplitSessionId)) {
        setFocusedSplitSessionId(activeSession.id);
      }
      return;
    }
    const replaceId = panes.some(pane => splitPaneId(pane) === focusedSplitSessionId)
      ? focusedSplitSessionId!
      : sessionSplitSessionIds(sessionSplitLayout)[0];
    if (replaceId === undefined) return;
    const next = replaceSessionSplit(sessionSplitLayout, replaceId, activeSession.id);
    if (next !== sessionSplitLayout) commitSessionSplitLayout(next);
    setFocusedSplitSessionId(activeSession.id);
  }, [activeSession, commitSessionSplitLayout, directedBackgroundTask, focusedSplitSessionId, sessionSplitLayout, state.route.kind]);
  useEffect(() => {
    const failed = () => setLayoutNotice(t("split.openFailed"));
    window.addEventListener("joko:partner-window-open-failed", failed);
    return () => window.removeEventListener("joko:partner-window-open-failed", failed);
  }, [t]);
  useEffect(() => {
    if (layoutNotice === undefined) return;
    const timer = window.setTimeout(() => setLayoutNotice(undefined), 4_000);
    return () => window.clearTimeout(timer);
  }, [layoutNotice]);
  const activeSessionIdRef = useRef<string | undefined>(activeSession?.id);
  activeSessionIdRef.current = activeSession?.id;
  const insertFileSelectionQuote = useCallback((sessionId: string, quote: ComposerFileSelectionQuoteDraft): void => {
    // Inspector portals may outlive one render of a route transition. Fence at
    // commit time as well as at SessionPane consumption time.
    const nextId = fileSelectionQuoteInsertionIdRef.current + 1;
    const insertion = fileSelectionQuoteInsertionFor(nextId, activeSessionIdRef.current, sessionId, quote);
    if (insertion === undefined) return;
    fileSelectionQuoteInsertionIdRef.current = nextId;
    setFileSelectionQuoteInsertion(insertion);
  }, []);
  const consumeFileSelectionQuote = useCallback((insertion: FileSelectionQuoteInsertion): void => {
    setFileSelectionQuoteInsertion((current) => current === insertion ? undefined : current);
  }, []);
  useEffect(() => {
    setFileSelectionQuoteInsertion((current) => current?.sessionId === activeSession?.id ? current : undefined);
    setFileAttachmentInsertion((current) => current?.sessionId === activeSession?.id ? current : undefined);
  }, [activeSession?.id]);
  const activeTarget = activeSession === undefined ? undefined : state.snapshot.targets.find((target) => target.id === activeSession.targetId);
  const settingsTargetIdRef = useRef<string | undefined>(activeTarget?.id);
  const settingsReturnRouteRef = useRef<AppRoute | undefined>(undefined);
  if (state.route.kind !== "settings") {
    settingsTargetIdRef.current = activeTarget?.id;
    settingsReturnRouteRef.current = state.route.kind === "session" && state.route.sessionId === undefined && activeSession !== undefined
      ? { ...state.route, sessionId: activeSession.id }
      : state.route;
  }
  const activeBackend = activeSession === undefined ? undefined : state.snapshot.backends.find((backend) => backend.id === activeSession.backendId);
  const activeObjectiveDialogHandoff = objectiveDialogHandoff !== undefined
    && activeSession !== undefined
    && state.connectionState === "connected"
    && objectiveDialogHandoff.serverId === state.activeProfile?.serverId
    && objectiveDialogHandoff.profileId === state.activeProfile?.id
    && objectiveDialogHandoff.origin === state.activeProfile?.origin
    && objectiveDialogHandoff.connectionGeneration === state.connectionGeneration
    && objectiveDialogHandoff.sessionId === activeSession.id
    && objectiveDialogHandoff.sessionGeneration === activeSession.generation
    ? objectiveDialogHandoff
    : undefined;
  const acknowledgedAttentionRef = useRef(new Set<string>());
  const attentionAckRetryTimerRef = useRef<{
    readonly key: string;
    readonly timer: number;
  } | undefined>(undefined);
  const attentionAckRetryTrackerRef = useRef(new SessionAttentionAcknowledgementRetryTracker());
  const [attentionAckRetryRevision, setAttentionAckRetryRevision] = useState(0);
  const [sidebarReadAttention, setSidebarReadAttention] = useState<{
    readonly owner: string; readonly cursors: ReadonlyMap<string, TimelineHistoryCursorView>;
  }>();
  const documentForeground = useDocumentForeground();
  const attentionProfile = state.activeProfile;
  const sidebarReadOwner = attentionProfile === undefined ? undefined : JSON.stringify([
    attentionProfile.serverId, attentionProfile.id, attentionProfile.origin, attentionProfile.deviceId, state.snapshot.generation.toString()
  ]);
  const viewedTaskAttention = useViewedTaskAttention(controller, row => {
    const key = sidebarAttentionReadKey({ id: row.sessionId, backendId: row.backendId, targetId: row.targetId, generation: BigInt(row.runtimeGeneration) });
    setSidebarReadAttention(current => {
      const observed = current?.cursors.get(key);
      if (!current || !observed || current.owner !== sidebarReadOwner || row.serviceGeneration !== state.snapshot.generation.toString()
        || observed.sequence.toString() !== row.cursor.sequence || observed.generation.toString() !== row.cursor.generation
        || observed.opaqueToken !== row.cursor.opaqueToken) return current;
      const cursors = new Map(current.cursors);
      cursors.delete(key);
      return { owner: current.owner, cursors };
    });
  });
  const workerReceipts = useMemo<WorkerAttentionReceipts>(() => new Map(), [connectionOwner]);
  const activeWorkerOwner = workerPaneOwner(connectionOwner, activeSession);
  const durableAttention = viewedTaskAttention.available && activeSession !== undefined && ordinaryViewedTask(activeSession)
    && (state.route.kind === "files" || state.route.kind === "session" && !state.route.partnerId && !state.route.backgroundExtensionId);
  const readingView = activeSession && activeChatExposed && sidebarReadOwner
    ? JSON.stringify([sidebarReadOwner, sidebarAttentionReadKey(activeSession)]) : undefined;
  const manualMark = activeSession?.attention?.manualUnread && activeSession.attention.unread
    ? activeSession.attention.subjectCursor.opaqueToken : undefined;
  // A reminder already present on entry is readable. A reminder published
  // during this visit survives passive foreground and reconnect observations.
  const [readingEntry, setReadingEntry] = useState({ view: readingView, mark: manualMark });
  if (readingEntry.view !== readingView) setReadingEntry({ view: readingView, mark: manualMark });
  const heldUnread = manualMark !== undefined && readingEntry.view === readingView && readingEntry.mark !== manualMark;
  const attentionThroughCursor = activeSession !== undefined && !heldUnread
    && !activeSession.collaborationWorker && !activeSession.pairedWorkerOrigin
    && (state.connectionState === "connected" || durableAttention && state.connectionState === "offline")
    && activeChatExposed
    && activeBackend?.capabilities.get("session.attention")?.supported === true
    ? viewerAttentionCursorWhenHistoryReady(activeSession, state.snapshot.generation, timelineHistory, documentForeground)
    : undefined;
  const viewedAttentionKey = activeSession && attentionThroughCursor ? sidebarAttentionReadKey(activeSession) : undefined;
  useLayoutEffect(() => {
    if (!sidebarReadOwner || !viewedAttentionKey || !attentionThroughCursor || document.visibilityState !== "visible" || !document.hasFocus()
      || (filesChatScope !== undefined && visibleFilesChatRef.current !== filesChatScope)) return;
    setSidebarReadAttention(current => {
      const previous = current?.owner === sidebarReadOwner ? current.cursors : undefined;
      const cursor = previous?.get(viewedAttentionKey);
      if (cursor?.generation === attentionThroughCursor.generation && cursor.sequence >= attentionThroughCursor.sequence) return current;
      const cursors = new Map(previous);
      cursors.delete(viewedAttentionKey);
      cursors.set(viewedAttentionKey, attentionThroughCursor);
      if (cursors.size > 512) cursors.delete(cursors.keys().next().value!);
      return { owner: sidebarReadOwner, cursors };
    });
  }, [sidebarReadOwner, viewedAttentionKey, attentionThroughCursor, filesChatScope]);
  const sidebarReadSnapshot = useMemo(() => {
    const cursors = new Map(sidebarReadAttention?.owner === sidebarReadOwner ? sidebarReadAttention?.cursors : undefined);
    for (const row of viewedTaskAttention.rows ?? []) {
      if (row.serviceGeneration !== state.snapshot.generation.toString()) continue;
      const key = sidebarAttentionReadKey({ id: row.sessionId, backendId: row.backendId, targetId: row.targetId, generation: BigInt(row.runtimeGeneration) });
      const cursor = { sequence: BigInt(row.cursor.sequence), generation: BigInt(row.cursor.generation), opaqueToken: row.cursor.opaqueToken };
      const latest = cursors.get(key);
      if (!latest || latest.generation === cursor.generation && latest.sequence < cursor.sequence) cursors.set(key, cursor);
    }
    return cursors.size > 0 ? { ...sidebarSnapshot, sessions: projectSidebarReadAttention(sidebarSnapshot.sessions, cursors) } : sidebarSnapshot;
  }, [sidebarReadAttention, sidebarReadOwner, sidebarSnapshot, viewedTaskAttention.rows, state.snapshot.generation]);
  const activeAttentionAckKey = state.activeProfile === undefined
    || activeSession === undefined
    || attentionThroughCursor === undefined
    ? undefined
    : sessionAttentionAcknowledgementKey(
        state.activeProfile.serverId,
        state.activeProfile.id,
        activeSession.id,
        state.snapshot.generation,
        attentionThroughCursor
      );
  attentionAckRetryTrackerRef.current.activate(activeAttentionAckKey);
  useEffect(() => {
    const key = activeAttentionAckKey;
    const pendingRetry = attentionAckRetryTimerRef.current;
    if (pendingRetry !== undefined && pendingRetry.key !== key) {
      window.clearTimeout(pendingRetry.timer);
      attentionAckRetryTimerRef.current = undefined;
    }
    if (activeSession === undefined || attentionThroughCursor === undefined || key === undefined
      || (durableAttention && (document.visibilityState !== "visible" || !document.hasFocus()))
      || (filesChatScope !== undefined && visibleFilesChatRef.current !== filesChatScope)) return;
    if (acknowledgedAttentionRef.current.has(key)) return;
    if (!attentionAckRetryTrackerRef.current.begin(key)) return;
    acknowledgedAttentionRef.current.add(key);
    if (acknowledgedAttentionRef.current.size > 512) {
      const oldest = acknowledgedAttentionRef.current.values().next().value as string | undefined;
      if (oldest !== undefined && oldest !== key) acknowledgedAttentionRef.current.delete(oldest);
    }
    const original = controllerRef.current;
    const acknowledge = async () => {
      if (durableAttention && await viewedTaskAttention.queue(activeSession, attentionThroughCursor, original.state.snapshot.generation)) return;
      const live = controllerRef.current.state;
      if (live.activeProfile?.id !== original.state.activeProfile?.id || live.activeProfile?.serverId !== original.state.activeProfile?.serverId
        || live.connectionGeneration !== original.state.connectionGeneration || live.connectionState !== "connected") {
        throw new DOMException("The original viewed task connection changed.", "AbortError");
      }
      await original.acknowledgeSessionAttention(activeSession.id, attentionThroughCursor);
    };
    void acknowledge().then(() => {
      attentionAckRetryTrackerRef.current.succeeded(key);
    }).catch((error: unknown) => {
      const delayMs = attentionAckRetryTrackerRef.current.failed(key, error);
      if (delayMs === undefined) {
        if (retrySessionAttentionAcknowledgement(error)) acknowledgedAttentionRef.current.delete(key);
        else if (viewedAttentionKey) setSidebarReadAttention(current => {
          if (!current || current.owner !== sidebarReadOwner || current.cursors.get(viewedAttentionKey) !== attentionThroughCursor) return current;
          const cursors = new Map(current.cursors);
          cursors.delete(viewedAttentionKey);
          return { owner: current.owner, cursors };
        });
        return;
      }
      acknowledgedAttentionRef.current.delete(key);
      const timer = window.setTimeout(() => {
        if (!attentionAckRetryTrackerRef.current.release(key)) return;
        attentionAckRetryTimerRef.current = undefined;
        setAttentionAckRetryRevision((current) => current + 1);
      }, delayMs);
      attentionAckRetryTimerRef.current = { key, timer };
    });
  }, [
    activeAttentionAckKey,
    activeSession,
    attentionAckRetryRevision,
    attentionThroughCursor,
    durableAttention,
    filesChatScope,
    sidebarReadOwner,
    viewedAttentionKey,
    viewedTaskAttention.queue
  ]);
  useEffect(() => () => {
    const retry = attentionAckRetryTimerRef.current;
    if (retry !== undefined) window.clearTimeout(retry.timer);
  }, []);
  const activeReviewerRun = reviewRunForReviewerSession(state.snapshot.reviewRuns, activeSession?.id);
  const activeImageAttachments = activeReviewerRun === undefined
    && resolveComposerAttachmentPolicy(activeBackend, activeSession?.model?.supportsImages).images;
  const insertFileAttachment = useCallback((sessionId: string, file: File, editable?: EditableImageSource): void => {
    if (!activeImageAttachments) return;
    const nextId = fileAttachmentInsertionIdRef.current + 1;
    const insertion = fileAttachmentInsertionFor(nextId, activeSessionIdRef.current, sessionId, file, editable);
    if (insertion === undefined) return;
    fileAttachmentInsertionIdRef.current = nextId;
    setFileAttachmentInsertion(insertion);
  }, [activeImageAttachments]);
  const activeWorkspaceId = activeSession?.localWorkspace?.workspaceId ?? (activeSession?.worktree === undefined
    ? activeTarget?.workspaceId
    : activeSession.worktree.state === "active" && !activeSession.worktree.checkoutPending ? activeSession.worktree.workspaceId : undefined);
  const activeWorkspace = activeWorkspaceId === undefined
    ? undefined
    : state.snapshot.workspaces.find((workspace) => workspace.id === activeWorkspaceId);
  const formalFilesMode = state.route.kind === "files"
    && activeSession !== undefined
    && activeTarget !== undefined
    && activeBackend?.capabilities.get("workspace.files")?.supported === true
    && activeWorkspace !== undefined;
  const filesDraftRef = useRef<{ readonly routeKey: string; readonly workspaceKey: string; readonly buffer: WorkspaceFileReconnectDraft } | undefined>(undefined);
  const filesProfile = state.activeProfile;
  const filesRouteKey = state.route.kind === "files" && state.route.file && filesProfile
    ? JSON.stringify([filesProfile.id, filesProfile.serverId, filesProfile.deviceId, filesProfile.endpointPublicKey ?? filesProfile.origin,
      state.route.sessionId, state.route.file]) : undefined;
  if (filesDraftRef.current?.routeKey !== filesRouteKey || state.connectionState === "connected" && !formalFilesMode) {
    filesDraftRef.current = undefined;
  }
  if (filesRouteKey && formalFilesMode && activeSession && activeWorkspace) {
    const workspaceKey = JSON.stringify([activeSession.id, activeWorkspace.id, activeWorkspace.targetId,
      activeWorkspace.serverPath, activeWorkspace.remoteWorkspace, activeWorkspace.trusted]);
    if (filesDraftRef.current?.workspaceKey !== workspaceKey) {
      filesDraftRef.current = { routeKey: filesRouteKey, workspaceKey, buffer: { current: undefined } };
    }
  }
  const activeTimelineHistoryRevision = activeSession === undefined
    ? 0n
    : state.snapshot.timelineHistoryRevisionBySession.get(activeSession.id) ?? 0n;
  const activeHistoryOwnerKey = activeSession === undefined ? undefined
    : timelineHistoryOwnerKey(state.activeProfile, state.snapshot.generation, activeSession.id, activeSession.generation, activeTimelineHistoryRevision);
  const requestTimelineHistoryPage = useCallback(async (
    sessionId: string,
    generation: bigint,
    historyRevision: bigint,
    beforeCursor: TimelineHistoryCursorView | undefined,
    reset: boolean,
    allowCached = true,
    searchOwner?: string
  ): Promise<void> => {
    const state = controllerRef.current.state;
    const selected = sessionForTaskRoute(state, sessionId);
    const nativeOwner = nativePageOwner(state, selected);
    const ownerKey = timelineHistoryOwnerKey(state.activeProfile, generation, sessionId, selected?.generation ?? 0n, historyRevision);
    const workerOwner = workerPaneOwner(authenticatedConnectionKey(state), selected);
    const sourceVersion = JSON.stringify([selected?.updatedAt, selected?.activeRunId, selected?.state]);
    const cached = reset && ownerKey ? timelineHistoryCacheRef.current.get(ownerKey) : undefined;
    const requestId = ++timelineHistoryRequestIdRef.current;
    if (allowCached && cached && cached.workerOwner === workerOwner && cached.sourceVersion === sourceVersion && selected?.activeRunId === undefined
      && selected?.state !== "running" && selected?.state !== "waiting" && selected?.state !== "retrying") {
      setTimelineHistory({ ...cached, loading: false }); return;
    }
    setTimelineHistory((previous) => {
      const current = previous?.ownerKey === ownerKey ? previous : cached;
      return reset || current?.sessionId !== sessionId || current.generation !== generation
      || current.historyRevision !== historyRevision
      ? {
          sessionId, generation, historyRevision, ownerKey, sourceVersion: current?.sourceVersion,
          nativePage: confirmedNativePage(state, selected, previous),
          items: current?.sessionId === sessionId && current.generation === generation && current.historyRevision === historyRevision
            ? current.items : [],
          ...(current?.nextBeforeCursor === undefined ? {} : { nextBeforeCursor: current.nextBeforeCursor }),
          initialized: false, loading: true
        }
      : {
          sessionId,
          generation,
          historyRevision,
          ownerKey,
          sourceVersion: current.sourceVersion,
          items: current.items,
          ...(current.nextBeforeCursor === undefined ? {} : { nextBeforeCursor: current.nextBeforeCursor }),
          initialized: current.initialized,
          loading: true
        };
    });
    try {
      const page = await controllerRef.current.loadSessionTimelinePage(sessionId, beforeCursor, 240);
      if (timelineHistoryRequestIdRef.current !== requestId) return;
      setTimelineHistory((current) => {
        if (current?.ownerKey !== ownerKey || current?.sessionId !== sessionId || current.generation !== generation
          || current.historyRevision !== historyRevision) return current;
        if (searchOwner !== undefined && currentMessageDeepLinkRef.current !== searchOwner) return { ...current, loading: false };
        const currentIds = new Set(current.items.map(item => item.id));
        // An older retained window proves the prefix only when the new page
        // reaches it. Otherwise its cursor must remain available to fill the gap.
        const retainsOlder = reset && current.items.length > 0 && page.items.length > 0
          && current.items[0]!.sequence < page.items[0]!.sequence
          && page.items.some(item => currentIds.has(item.id));
        const nextBeforeCursor = retainsOlder ? current.nextBeforeCursor : page.nextBeforeCursor;
        return {
          sessionId,
          generation,
          historyRevision,
          ownerKey,
          workerOwner,
          sourceVersion,
          nativePage: reset && nativeOwner && page.nativeMarkers?.length
            ? { owner: nativeOwner, markers: page.nativeMarkers, items: page.items } : undefined,
          items: reset ? mergeTimelineWindows(page.items, current.items) : mergeTimelineWindows(current.items, page.items),
          ...(nextBeforeCursor === undefined ? {} : { nextBeforeCursor }),
          initialized: true,
          loading: false
        };
      });
    } catch (error) {
      if (timelineHistoryRequestIdRef.current !== requestId) return;
      setTimelineHistory((current) => current?.ownerKey !== ownerKey || current?.sessionId !== sessionId || current.generation !== generation
        || current.historyRevision !== historyRevision
        ? current
        : { ...current, nativePage: undefined, loading: false, ...(searchOwner !== undefined && currentMessageDeepLinkRef.current !== searchOwner
          ? {} : { error: messageOf(error, "Unable to load task history.") }) });
    }
  }, []);

  useEffect(() => {
    const stayedConnected = timelineHistoryConnectionRef.current === "connected" && state.connectionState === "connected";
    timelineHistoryConnectionRef.current = state.connectionState;
    if (activeSession === undefined) {
      timelineHistoryRequestIdRef.current += 1;
      setTimelineHistory(undefined);
      return;
    }
    if (state.connectionState !== "connected") return;
    // A reconnect can precede replay of the Session descriptor. Its old
    // source version is not evidence that the cached transcript is current.
    void requestTimelineHistoryPage(activeSession.id, state.snapshot.generation, activeTimelineHistoryRevision, undefined, true, stayedConnected);
  }, [activeSession?.id, activeSession?.generation, activeTimelineHistoryRevision, activeWorkerOwner, requestTimelineHistoryPage, state.connectionState,
    state.snapshot.generation, state.activeProfile?.id, state.activeProfile?.serverId, state.activeProfile?.origin]);

  const recentActiveTimeline = activeSession === undefined ? EMPTY_TIMELINE : state.snapshot.timelineBySession.get(activeSession.id) ?? EMPTY_TIMELINE;
  const activeHistory = activeSession !== undefined && timelineHistory?.sessionId === activeSession.id
    && timelineHistory.ownerKey === activeHistoryOwnerKey
    && timelineHistory.generation === state.snapshot.generation
    && timelineHistory.historyRevision === activeTimelineHistoryRevision
    ? timelineHistory
    : undefined;
  useViewedWorkerAttention(controller, activeSession, activeHistory,
    documentForeground && activeSession !== undefined && activeHistory?.workerOwner === activeWorkerOwner
      && visibleTaskPaneSessionIds.includes(activeSession.id), workerReceipts);
  useEffect(() => {
    const pending = pendingDesktopDeepLinkDelivery;
    if (pending === undefined || desktopDeepLinkRendererOccurrenceRef.current !== pending.rendererOccurrence) return;
    if (pending.kind === "portable") {
      if (portableImportRequest?.id !== pending.requestId) return;
    } else {
      const { navigation } = pending;
      if ((state.navigationRevision ?? 0) <= pending.sourceNavigationRevision
        || window.location.hash !== pending.expectedHash || !desktopDeepLinkNavigationMatchesRoute(navigation, state.route)) return;
      if (navigation.kind === "session" && (state.connectionState !== "connected" || activeHistory?.initialized !== true
        || activeHistory.loading || activeHistory.error !== undefined || activeHistory.sessionId !== navigation.sessionId
        || visibleSplitTasks === undefined || visibleSplitTasks.scope !== activeTaskPaneScope
        || !visibleSplitTasks.sessionIds.includes(navigation.sessionId))) return;
    }
    const api = window.jokoDesktop?.deepLinks;
    if (api === undefined) return;
    setPendingDesktopDeepLinkDelivery((current) => current?.delivery.documentOccurrence === pending.delivery.documentOccurrence
      && current.delivery.deliveryOccurrence === pending.delivery.deliveryOccurrence ? undefined : current);
    void api.acknowledge({
      documentOccurrence: pending.delivery.documentOccurrence,
      deliveryOccurrence: pending.delivery.deliveryOccurrence
    }).catch(() => false);
  }, [activeHistory, activeTaskPaneScope, pendingDesktopDeepLinkDelivery, portableImportRequest?.id,
    state.connectionState, state.navigationRevision, state.route, visibleSplitTasks]);
  const activeHistoryItems = activeHistory?.initialized || activeHistory?.items.length
    ? activeHistory.items : confirmedNativePage(state, activeSession, timelineHistory)?.items;
  const recentAndHistoricalTimeline = useMemo(
    () => activeHistoryItems === undefined
      ? recentActiveTimeline
      : mergeTimelineWindows(recentActiveTimeline, activeHistoryItems),
    [activeHistoryItems, recentActiveTimeline]
  );
  const messageId = state.route.kind === "session" ? state.route.messageId : undefined;
  const messageEventId = state.route.kind === "session" ? state.route.messageEventId : undefined;
  const messageLinkKey = activeSession === undefined || (messageId === undefined && messageEventId === undefined) ? undefined
    : JSON.stringify([state.activeProfile?.id, activeSession.id, messageEventId, messageId, state.snapshot.generation.toString(), state.navigationRevision ?? 0]);
  const searchHistory = searchTimelineWindow?.ownerKey === activeHistoryOwnerKey && searchTimelineWindow?.linkKey === messageLinkKey
    ? searchTimelineWindow : undefined;
  const activeTimeline = useMemo(() => searchHistory === undefined ? recentAndHistoricalTimeline
    : mergeTimelineWindows(recentAndHistoricalTimeline, searchHistory.items), [recentAndHistoricalTimeline, searchHistory]);
  const searchHistoryGapBefore = useMemo(() => {
    const recentFirst = activeHistoryItems?.[0] ?? recentAndHistoricalTimeline[0];
    if (searchHistory === undefined || recentFirst === undefined || activeHistory?.initialized !== true
      || activeHistory.nextBeforeCursor === undefined || recentAndHistoricalTimeline.some(item => messageId !== undefined ? item.id === messageId : item.sourceEventId === messageEventId || item.id === messageEventId)) return undefined;
    const searchEnd = searchHistory.items.at(-1);
    return searchEnd !== undefined && searchEnd.sequence < activeHistory.nextBeforeCursor.sequence ? recentFirst.id : undefined;
  }, [activeHistory, activeHistoryItems, messageEventId, messageId, recentAndHistoricalTimeline, searchHistory]);
  const loadEarlierTimeline = useCallback(async (searchOwner?: string): Promise<void> => {
    if (activeSession === undefined || activeHistory?.loading === true) return;
    if (activeHistory?.initialized === true && activeHistory.nextBeforeCursor === undefined) return;
    await requestTimelineHistoryPage(
      activeSession.id,
      state.snapshot.generation,
      activeTimelineHistoryRevision,
      activeHistory?.nextBeforeCursor,
      activeHistory?.initialized !== true,
      true,
      searchOwner
    );
  }, [activeHistory, activeSession, activeTimelineHistoryRevision, requestTimelineHistoryPage, state.snapshot.generation]);

  useEffect(() => {
    if (activeSession === undefined || (messageId === undefined && messageEventId === undefined) || messageLinkKey === undefined) {
      if (currentMessageDeepLinkRef.current !== undefined) messageJumpGenerationRef.current += 1;
      currentMessageDeepLinkRef.current = undefined;
      handledMessageDeepLinkRef.current = undefined;
      loadingMessageDeepLinkRef.current = undefined;
      failedMessageDeepLinkRef.current = undefined;
      messageDeepLinkHistorySearchRef.current = undefined;
      setRetryableMessageDeepLinkKey(undefined);
      setTimelineFocusRequest(undefined);
      return;
    }
    const matchesTargetItem = (item: TimelineItemView): boolean => messageId !== undefined
      ? item.id === messageId
      : item.sourceEventId === messageEventId || item.id === messageEventId;
    const linkOccurrenceKey = messageLinkKey;
    // History changes retire pending reads. A completed jump belongs to the original navigation.
    const deepLinkKey = `${linkOccurrenceKey}\u0000${activeHistoryOwnerKey ?? activeTimelineHistoryRevision}`;
    if (currentMessageDeepLinkRef.current !== deepLinkKey) {
      messageJumpGenerationRef.current += 1;
      currentMessageDeepLinkRef.current = deepLinkKey;
      if (handledMessageDeepLinkRef.current !== linkOccurrenceKey) handledMessageDeepLinkRef.current = undefined;
      loadingMessageDeepLinkRef.current = undefined;
      failedMessageDeepLinkRef.current = undefined;
      setRetryableMessageDeepLinkKey(undefined);
      messageDeepLinkHistorySearchRef.current = {
        key: deepLinkKey,
        seenCursors: new Set(),
        pageRequests: 0
      };
    }
    if (handledMessageDeepLinkRef.current === linkOccurrenceKey) return;
    const matchedTimelineItem = activeTimeline.find(matchesTargetItem);
    if (matchedTimelineItem !== undefined) {
      handledMessageDeepLinkRef.current = linkOccurrenceKey;
      if (loadingMessageDeepLinkRef.current === deepLinkKey) {
        const busyKey = `message-link:${messageJumpGenerationRef.current}`;
        loadingMessageDeepLinkRef.current = undefined;
        setBusyAction((current) => current === busyKey ? undefined : current);
      }
      messageDeepLinkHistorySearchRef.current = undefined;
      setRetryableMessageDeepLinkKey(undefined);
      setActionError(undefined);
      setTimelineFocusRequest({
        profileId: state.activeProfile?.id,
        sessionId: activeSession.id,
        generation: state.snapshot.generation,
        historyRevision: activeTimelineHistoryRevision,
        itemId: matchedTimelineItem.id,
        requestId: ++timelineFocusRequestIdRef.current
      });
      return;
    }
    if (failedMessageDeepLinkRef.current === deepLinkKey) return;
    const failMessageLink = (retryable = false): void => {
      failedMessageDeepLinkRef.current = deepLinkKey;
      setRetryableMessageDeepLinkKey(retryable ? deepLinkKey : undefined);
      setActionError(t(retryable ? "nav.messageSearchFailed" : "nav.messageJumpUnavailable"));
    };
    if (state.connectionState !== "connected") return;
    if (messageEventId !== undefined) {
      if (loadingMessageDeepLinkRef.current === deepLinkKey) return;
      loadingMessageDeepLinkRef.current = deepLinkKey;
      const jumpGeneration = ++messageJumpGenerationRef.current;
      const busyKey = `message-link:${jumpGeneration}`;
      const isPending = (): boolean => {
        const current = controllerRef.current.state;
        const source = sessionForTaskRoute(current, activeSession.id);
        const currentHistoryRevision = current.snapshot.timelineHistoryRevisionBySession.get(activeSession.id) ?? 0n;
        return messageJumpGenerationRef.current === jumpGeneration && currentMessageDeepLinkRef.current === deepLinkKey
          && loadingMessageDeepLinkRef.current === deepLinkKey && current.connectionState === "connected"
          && current.connectionGeneration === state.connectionGeneration && current.navigationRevision === state.navigationRevision
          && current.route.kind === "session" && current.route.messageId === messageId && current.route.messageEventId === messageEventId
          && source !== undefined && timelineHistoryOwnerKey(current.activeProfile, current.snapshot.generation, source.id, source.generation,
            currentHistoryRevision) === activeHistoryOwnerKey;
      };
      setActionError(undefined);
      setBusyAction(busyKey);
      void controllerRef.current.loadSessionTimelineAround(activeSession.id, messageEventId, 160).then((items) => {
        if (!isPending()) return;
        const targetItem = items.find(matchesTargetItem);
        if (targetItem === undefined) throw new Error(t("nav.messageJumpUnavailable"));
        handledMessageDeepLinkRef.current = linkOccurrenceKey;
        setSearchTimelineWindow({
          ownerKey: activeHistoryOwnerKey,
          linkKey: linkOccurrenceKey,
          items
        });
        setTimelineFocusRequest({
          profileId: state.activeProfile?.id,
          sessionId: activeSession.id,
          generation: state.snapshot.generation,
          historyRevision: activeTimelineHistoryRevision,
          itemId: targetItem.id,
          requestId: ++timelineFocusRequestIdRef.current
        });
      }).catch((error: unknown) => {
        if (isPending()) {
          failedMessageDeepLinkRef.current = deepLinkKey;
          setActionError(messageOf(error, t("nav.messageJumpUnavailable")));
        }
      }).finally(() => {
        if (messageJumpGenerationRef.current === jumpGeneration && loadingMessageDeepLinkRef.current === deepLinkKey) loadingMessageDeepLinkRef.current = undefined;
        setBusyAction((current) => current === busyKey ? undefined : current);
      });
      return;
    }
    if (activeHistory?.error !== undefined) {
      failMessageLink(true);
      return;
    }
    if (activeHistory?.initialized !== true || activeHistory.loading) return;
    if (activeHistory.nextBeforeCursor === undefined) {
      failMessageLink();
      return;
    }
    const search = messageDeepLinkHistorySearchRef.current;
    const nextCursor = activeHistory.nextBeforeCursor;
    if (search === undefined || search.key !== deepLinkKey
      || !reserveMessageDeepLinkHistoryPage(search, nextCursor)) {
      failMessageLink();
      return;
    }
    void requestTimelineHistoryPage(activeSession.id, state.snapshot.generation, activeTimelineHistoryRevision, activeHistory.nextBeforeCursor, false);
  }, [activeHistory, activeHistoryOwnerKey, activeSession, activeTimeline, activeTimelineHistoryRevision, messageEventId, messageId, messageLinkKey,
    requestTimelineHistoryPage, state.activeProfile?.id, state.connectionGeneration, state.connectionState, state.navigationRevision, state.snapshot.generation, t]);

  useEffect(() => {
    if (searchHistoryGapBefore === undefined || searchHistory === undefined || activeSession === undefined
      || state.connectionState !== "connected" || activeHistory?.loading || activeHistory?.error) return;
    const cursor = activeHistory?.nextBeforeCursor;
    const search = messageDeepLinkHistorySearchRef.current;
    const key = `${searchHistory.linkKey}\u0000${activeHistoryOwnerKey ?? activeTimelineHistoryRevision}`;
    if (cursor === undefined || search?.key !== key || !reserveMessageDeepLinkHistoryPage(search, cursor)) return;
    void loadEarlierTimeline(key);
  }, [activeHistory, activeHistoryOwnerKey, activeSession, activeTimelineHistoryRevision, loadEarlierTimeline, searchHistory, searchHistoryGapBefore, state.connectionState]);
  const activeExtensionWidgets = activeSession === undefined ? [] : state.snapshot.extensionWidgetsBySession.get(activeSession.id) ?? [];
  const activeExtensionStatuses = activeSession === undefined ? [] : state.snapshot.extensionStatusesBySession.get(activeSession.id) ?? [];
  const interactions = useMemo(() => [...state.snapshot.interactions].sort((a, b) =>
    Number(a.sessionId !== activeSession?.id) - Number(b.sessionId !== activeSession?.id) ||
    interactionPriority(a.kind) - interactionPriority(b.kind) ||
    a.createdAt - b.createdAt
  ), [activeSession?.id, state.snapshot.interactions]);
  const activeInteractions = (state.route.kind === "session" || state.route.kind === "files") && activeSession !== undefined ? interactions.filter((interaction) => interaction.sessionId === activeSession.id) : [];
  const backgroundInteraction = interactions.find((interaction) => interaction.sessionId.length > 0 && interaction.sessionId !== activeSession?.id
    && (state.snapshot.sessions.some(session => session.id === interaction.sessionId && !session.hidden)
      || interaction.permissionSubject?.kind === "customTool" && interaction.permissionSubject.toolId === "plugin_managed_task"));

  const shortcutOverrides = state.preferences.appShortcutOverrides;
  const commandOwner = !auxiliaryApplicationWindow && state.route.kind !== "sharedTask" && state.sessionAccess === undefined
    && state.taskSource?.kind !== "joined" ? connectionOwner : undefined;
  const extensionViewCommands = useExtensionViewCommands(controller, commandOwner, shortcutOverrides, t);
  const shortcutInspectorOpen = state.preferences.inspectorOpen
    && state.route.kind === "session"
    && activeSession !== undefined
    && activeReviewerRun === undefined;
  // Keep the host browser's bookmarks shortcut and independent Inspector windows untouched.
  const toggleTaskInspector = window.jokoDesktop !== undefined && !auxiliaryApplicationWindow
    && state.ready && connectionOwner !== undefined && state.route.kind === "session"
    && !backgroundTaskRoute && !explicitSessionOwnerPending && activeSession !== undefined && !activeSession.hidden
    && state.sessionAccess === undefined && state.taskSource?.kind !== "joined" && activeReviewerRun === undefined && !inspectorDetached
    ? () => runAction("toggle-inspector", () => controller.setInspectorOpen(!shortcutInspectorOpen))
    : undefined;
  const hasTaskCommandOwner = !auxiliaryApplicationWindow
    && activeSession !== undefined && !backgroundTaskRoute && !explicitSessionOwnerPending && connectionOwner !== undefined;
  // The dialog takes focus. Keep its original pane instead of resolving the route again at Save.
  const currentRenameSession = (source: AppController): SessionView | undefined => {
    if (!renameRequest || renameRequest.owner !== authenticatedConnectionKey(source.state)) return;
    const { session, commandFocus } = renameRequest;
    if (!commandFocus) return session;
    if (!hasTaskCommandOwner || !shortcutAvailableInWindow("rename-task") || source.isMachineRouteHandoffPending?.()
      || source.state.navigationRevision !== renameRequest.navigationRevision || !visibleTaskPaneSessionIds.includes(session.id)) return;
    const live = focusedCommandTask(source.state, commandFocus);
    if (!live || live.targetId !== session.targetId || live.backendId !== session.backendId || live.name !== session.name) return;
    return session;
  };
  const renameSession = currentRenameSession(controller);
  useEffect(() => {
    if (renameRequest && !renameSession) setRenameRequest(current => current === renameRequest ? undefined : current);
  }, [renameRequest, renameSession]);
  const taskShortcutOwners = ".browser-canvas, .remote-browser__viewport, [role=menu], [role=dialog], [role=listbox]";
  const taskCommand = (id: "open-task-new-window" | "copy-session-link" | "rename-task" | "focus-composer", focus: TaskCommandFocus | undefined) => {
    if (!hasTaskCommandOwner || !focus || !visibleTaskPaneSessionIds.includes(focus.sessionId)
      || !shortcutAvailableInWindow(id)) return;
    const task = focusedCommandTask(state, focus);
    if (!task) return;
    return () => {
      const current = controllerRef.current;
      if (current.isMachineRouteHandoffPending?.() || !shortcutAvailableInWindow(id)
        || authenticatedConnectionKey(current.state) !== connectionOwner || current.state.navigationRevision !== state.navigationRevision
        || focusedCommandTask(current.state, focus)?.targetId !== task.targetId) return false;
      if (id === "focus-composer") {
        const active = captureTaskCommandFocus(document);
        return active?.sessionId === focus.sessionId && active.generation === focus.generation
          && document.visibilityState === "visible" && document.hasFocus() && !document.activeElement?.closest(taskShortcutOwners)
          && dispatchAppInputComposerAction(document, { kind: "focus", immediate: true });
      }
      if (id === "rename-task") requestRename(task, focus);
      else if (id === "copy-session-link") copyTaskLink(task, state.activeProfile?.id, focus);
      else openTaskWindow(task);
      return true;
    };
  };
  const navigateFromApplicationMenu = async (route: Parameters<AppController["navigate"]>[0], canNavigate: () => boolean = () => true): Promise<boolean> => {
    if (state.route.kind !== "files") {
      if (!canNavigate()) return false;
      controller.navigate(route);
      return true;
    }
    const filesSessionId = state.route.sessionId;
    const allowed = await requestWorkspaceDocumentLeave({
      reason: "switch-session",
      matches: (identity) => identity.sessionId === filesSessionId
    });
    if (allowed && canNavigate()) controller.navigate(route);
    else return false;
    return allowed;
  };
  const navigateFromShortcut = (route: Parameters<AppController["navigate"]>[0]): void => {
    void navigateFromApplicationMenu(route);
  };
  const productFeedbackBridge = !auxiliaryApplicationWindow && state.connectionState === "connected" && state.activeProfile?.managedLocal === true
    && state.managedOrchestratorStatus?.state === "ready" && state.managedOrchestratorStatus.connection.serverId === state.activeProfile.serverId
    ? window.jokoDesktop?.productFeedback : undefined;
  const openProductFeedback = (): void => {
    if (productFeedbackBridge) navigateFromShortcut({ kind: "productFeedback" });
    else runAction("product-feedback", () => controller.openHttpLink(JOKO_PRODUCT_FEEDBACK_URL, { forceExternal: true }));
  };
  const desktopTaskHistory = window.jokoDesktop !== undefined && !auxiliaryApplicationWindow;
  const historyOwner = desktopTaskHistory ? connectionOwner : undefined;
  const historySessionId = state.route.kind === "session" && state.route.backgroundExtensionId === undefined
    && activeSession?.id === state.route.sessionId ? state.route.sessionId : undefined;
  const accessibleHistoryIds = useMemo(() => new Set(state.snapshot.sessions
    .filter(session => !session.archived && !session.hidden).map(session => session.id)), [state.snapshot.sessions]);
  const [taskHistory, setTaskHistory] = useState(EMPTY_SESSION_VISIT_HISTORY);
  const historyHop = useRef<ReturnType<typeof sessionVisitTarget>>(undefined);
  useLayoutEffect(() => {
    const hop = historyHop.current;
    historyHop.current = undefined;
    setTaskHistory(prior => updateSessionVisitHistory(prior, historyOwner, accessibleHistoryIds, historySessionId, hop));
  }, [accessibleHistoryIds, historyOwner, historySessionId]);
  const previousVisit = sessionVisitTarget(taskHistory, historyOwner, historySessionId, -1);
  const nextVisit = sessionVisitTarget(taskHistory, historyOwner, historySessionId, 1);
  const visitTask = (target: ReturnType<typeof sessionVisitTarget>): boolean => {
    if (target === undefined || !accessibleHistoryIds.has(target.id)) return false;
    void navigateFromApplicationMenu({ kind: "session", sessionId: target.id }, () => {
      const current = controllerRef.current.state;
      if (authenticatedConnectionKey(current) !== target.owner
        || !current.snapshot.sessions.some(session => session.id === target.id && !session.hidden && !session.archived)) return false;
      historyHop.current = target;
      return true;
    });
    return true;
  };
  const ownsHistoryKeys = (event: KeyboardEvent) => !(event.target instanceof Element
    && event.target.closest(".xterm, .cm-editor, input, textarea, select, [contenteditable='true']"));
  useAppShortcut("session-history-back", shortcutOverrides, event => ownsHistoryKeys(event) && visitTask(previousVisit), { enabled: desktopTaskHistory });
  useAppShortcut("session-history-forward", shortcutOverrides, event => ownsHistoryKeys(event) && visitTask(nextVisit), { enabled: desktopTaskHistory });
  useSessionHistoryInput(
    state.ready && state.route.kind !== "sharedTask" && state.sessionAccess === undefined && state.taskSource?.kind !== "joined"
      ? historyOwner : undefined,
    direction => visitTask(direction === -1 ? previousVisit : nextVisit)
  );
  const applicationMenuPreferences = {
    navigationOpen: effectiveNavigationOpen,
    windowZoom: state.preferences.windowZoom
  } as const;
  applicationMenuTargetRef.current = {
    preferences: applicationMenuPreferences,
    openAbout: async () => {
      if (await navigateFromApplicationMenu({ kind: "settings" })) window.location.hash = "#/settings/about";
    },
    openHelp: async () => {
      if (await navigateFromApplicationMenu({ kind: "settings" })) {
        window.location.hash = "#/settings/general?help=1";
        window.dispatchEvent(new Event("joko:open-help"));
      }
    },
    openNewSession: async () => { await navigateFromApplicationMenu({ kind: "newSession" }); },
    openSettings: async () => { await navigateFromApplicationMenu({ kind: "settings" }); },
    openTaskStatusSettings: async () => {
      if (await navigateFromApplicationMenu({ kind: "settings" })) window.location.hash = "#/settings/taskStatus";
    },
    checkForUpdates: async () => {
      const desktop = window.jokoDesktop;
      if (desktop === undefined) return;
      const status = await desktop.updates?.getStatus().catch(() => undefined);
      const notice: DesktopUpdateCheckNotice = status?.status === "downloading" && status.startup !== true
        ? { key: "desktop.updateDownloadingTitle", values: { version: status.version } }
        : desktopUpdateCheckNotice(await desktop.checkForUpdates());
      applicationMenuNoticeIdRef.current += 1;
      setApplicationMenuNotice({
        id: applicationMenuNoticeIdRef.current,
        ...notice
      });
    },
    setNavigationOpen: async (open) => setWindowNavigationOpen(open),
    changeWindowZoom: (intent) => controller.changeWindowZoom(intent),
    onError: (error) => setActionError(messageOf(error, t("error.unexpected")))
  };
  applicationMenuCommandQueue.sync(applicationMenuPreferences);
  const applicationMenuAccelerators = desktopApplicationMenuAccelerators(shortcutOverrides);
  const regionCapturePlatform = currentAppShortcutPlatform();
  const regionCaptureCombo = effectiveAppShortcutCombos("capture-region", shortcutOverrides, regionCapturePlatform)[0];
  const regionCaptureAccelerator = regionCaptureCombo === undefined ? null : comboToElectronAccelerator(regionCaptureCombo, regionCapturePlatform);
  useEffect(() => {
    const capture = window.jokoDesktop?.regionCapture;
    if (!capture || !state.ready || auxiliaryApplicationWindow) return;
    void capture.configure(connectionOwner ?? null, regionCaptureAccelerator).catch(() => undefined);
  }, [state.ready, auxiliaryApplicationWindow, connectionOwner, regionCaptureAccelerator]);
  const awayGuardCombo = useAwayGuardShortcut(shortcutOverrides, regionCapturePlatform)[0];
  const awayGuardAccelerator = awayGuardCombo === undefined ? null : comboToElectronAccelerator(awayGuardCombo, regionCapturePlatform);
  useEffect(() => {
    const awayGuard = window.jokoDesktop?.awayGuard;
    if (!awayGuard?.configureShortcut || !state.ready || auxiliaryApplicationWindow) return;
    void awayGuard.configureShortcut(awayGuardAccelerator).catch(() => undefined);
  }, [state.ready, auxiliaryApplicationWindow, awayGuardAccelerator]);

  // Subscribe before the initial full accelerator sync. Main holds menu
  // commands behind that sync, so no cold-start click can outrun this listener.
  useEffect(() => auxiliaryApplicationWindow ? undefined : window.jokoDesktop?.applicationMenu.onCommand((command) => {
    // Native menu commands do not traverse the DOM's modal/inert boundary.
    // Discard them while startup update owns the renderer; window chrome uses
    // its separate preload APIs and remains available.
    if (isStartupUpdateInteractionBlocked()) return;
    applicationMenuCommandQueue.handle(command);
  }), [applicationMenuCommandQueue, auxiliaryApplicationWindow]);
  useEffect(() => {
    if (!state.ready || auxiliaryApplicationWindow) return;
    void window.jokoDesktop?.applicationMenu.configure(applicationMenuAccelerators).catch(() => undefined);
  }, [
    applicationMenuAccelerators.newSessionAccelerator,
    applicationMenuAccelerators.openSettingsAccelerator,
    applicationMenuAccelerators.toggleSidebarAccelerator,
    auxiliaryApplicationWindow,
    state.ready
  ]);

  useAppShortcut("new-maker", shortcutOverrides, (event) => {
    if (shortcutBlocked(event)) return false;
    navigateFromShortcut({ kind: "newSession" });
    return true;
  });
  const dispatchApplicationInputCommand = (action: DedicatedHardwareCommand): void => {
    if (!state.ready || document.body.classList.contains("modal-open")) return;
    if (action === "previous-panel" || action === "next-panel") {
      window.dispatchEvent(new CustomEvent(GAMEPAD_PANEL_EVENT, { detail: action === "previous-panel" ? -1 : 1 }));
      return;
    }
    if (isGamepadInspectorAction(action)) {
      if (state.connectionState !== "connected" || state.route.kind !== "session" || state.activeProfile === undefined) return;
      const root = currentGamepadTaskRoot(document);
      const sessionId = root?.dataset.inputSessionId;
      const owner = state.snapshot.sessions.find((candidate) => candidate.id === sessionId);
      if (owner === undefined || owner.archived || reviewRunForReviewerSession(state.snapshot.reviewRuns, owner.id) !== undefined) return;
      const request: GamepadInspectorRequest = {
        requestId: ++inspectorGamepadRequestIdRef.current, action, sessionId: owner.id,
        sessionGeneration: owner.generation, connectionGeneration: state.snapshot.generation,
        profileId: state.activeProfile.id,
        navigationRevision: (state.navigationRevision ?? 0) + Number(activeSession?.id !== owner.id)
      };
      if (activeSession?.id === owner.id) setInspectorGamepadRequest(request);
      else void navigateFromApplicationMenu({ kind: "session", sessionId: owner.id }).then((allowed) => {
        if (allowed) setInspectorGamepadRequest(request);
      }).catch((error: unknown) => setActionError(messageOf(error, t("error.unexpected"))));
      return;
    }
    if (action === "new-task") { navigateFromShortcut({ kind: "newSession" }); return; }
    if (action === "open-settings") { navigateFromShortcut({ kind: "settings" }); return; }
    if (action === "open-skills") { navigateFromShortcut({ kind: "tools", tab: "skills" }); return; }
    if (action === "open-schedules") { navigateFromShortcut({ kind: "schedules" }); return; }
    if (action === "open-folder") {
      if (document.querySelector("[role='listbox'], [data-new-task-project-picker][data-state='open']") !== null) return;
      const profile = state.activeProfile;
      if (state.connectionState !== "connected" || profile === undefined) return;
      const request: NewSessionProjectPickerRequest = {
        requestId: ++projectPickerRequestIdRef.current,
        ownerDocument: document,
        profileId: profile.id,
        serverId: profile.serverId,
        connectionGeneration: state.snapshot.generation,
        sourceNavigationRevision: state.navigationRevision ?? 0
      };
      const requestOwnsNavigation = (): boolean => {
        const current = controllerRef.current.state;
        const ownerWindow = request.ownerDocument.defaultView;
        return projectPickerRequestIdRef.current === request.requestId
          && ownerWindow !== null && !ownerWindow.closed
          && request.ownerDocument.visibilityState === "visible" && request.ownerDocument.hasFocus()
          && request.ownerDocument.body.dataset.appShortcutRecording !== "1"
          && request.ownerDocument.querySelector("[role='listbox'], [data-new-task-project-picker][data-state='open']") === null
          && request.ownerDocument.querySelector("[data-gamepad-preview]") === null
          && current.connectionState === "connected" && current.activeProfile?.id === request.profileId
          && current.activeProfile.serverId === request.serverId && current.snapshot.generation === request.connectionGeneration
          && (current.navigationRevision ?? 0) === request.sourceNavigationRevision;
      };
      void navigateFromApplicationMenu({ kind: "newSession" }, requestOwnsNavigation).then((allowed) => {
        if (!allowed || projectPickerRequestIdRef.current !== request.requestId) return;
        const current = controllerRef.current.state;
        const navigationRevision = current.navigationRevision ?? 0;
        if (current.connectionState !== "connected" || current.activeProfile?.id !== request.profileId
          || current.activeProfile.serverId !== request.serverId || current.snapshot.generation !== request.connectionGeneration
          || navigationRevision < request.sourceNavigationRevision || navigationRevision > request.sourceNavigationRevision + 1
          || navigationRevision !== request.sourceNavigationRevision && current.route.kind !== "newSession") return;
        setProjectPickerRequest(request);
      }).catch((error: unknown) => {
        if (projectPickerRequestIdRef.current === request.requestId) setActionError(messageOf(error, t("error.unexpected")));
      });
      return;
    }
    if (action === "navigate-back") { if (window.history.length > 1) window.history.back(); return; }
    if (action === "navigate-forward") { window.history.forward(); return; }
    if (action === "toggle-fullscreen") {
      runAction("gamepad-fullscreen", () => toggleGamepadFullscreen(document, window.jokoDesktop, t("settings.gamepad.fullscreenUnavailable")));
      return;
    }
    if (action === "feedback") {
      openProductFeedback();
      return;
    }
    if (action === "toggle-sidebar") { setWindowNavigationOpen(!effectiveNavigationOpen); return; }
    if (action === "toggle-inspector") {
      if (state.route.kind === "session" && activeSession !== undefined && activeReviewerRun === undefined) runAction("gamepad-inspector", () => controller.setInspectorOpen(!inspectorOpen));
      return;
    }
    if (state.connectionState !== "connected") return;
    if (action !== "previous-task" && action !== "next-task") return;
    const visible = [...document.querySelectorAll<HTMLElement>(".sidebar [data-session-id], .workspace-session-tabs-bar [data-session-id]")]
      .filter((element) => element.getClientRects().length > 0 && element.closest("[aria-hidden='true'], [inert]") === null);
    const ids = [...new Set(visible.map((element) => element.dataset.sessionId).filter((id): id is string => id !== undefined))];
    if (ids.length === 0) return;
    const selected = state.route.kind === "session" || state.route.kind === "files" ? state.route.sessionId : undefined;
    const index = selected === undefined ? -1 : ids.indexOf(selected);
    const sessionId = ids[index === -1 ? 0 : (index + (action === "previous-task" ? -1 : 1) + ids.length) % ids.length];
    if (sessionId !== undefined && sessionId !== selected) navigateFromShortcut({ kind: "session", sessionId });
  };
  useGamepadInput(`${state.activeProfile?.id ?? ""}:${state.connectionState}:${appRouteHash(state.route)}:${focusedSplitSessionId ?? activeSession?.id ?? ""}:${activeSession?.generation ?? ""}`, (action) => {
    if (action !== "none" && action !== "voice") dispatchApplicationInputCommand(action);
  });
  useDedicatedHardwareInput(dedicatedHardwareBridge, {
    command: (action) => {
      dispatchApplicationInputCommand(action);
      return true;
    },
    task: ({ task, focusRequestId }) => {
      if (auxiliaryApplicationWindow || document.body.classList.contains("modal-open")) return false;
      if (task.focusWindow && focusRequestId === null) return false;
      const source = controllerRef.current.state;
      const profile = source.activeProfile;
      const session = source.snapshot.sessions.find((candidate) => candidate.id === task.sessionId);
      if (!source.ready || source.connectionState !== "connected" || profile?.id !== task.profileId
        || profile.serverId !== task.serverId
        || source.snapshot.generation.toString(10) !== task.connectionGeneration
        || source.snapshot.revision.toString(10) !== task.snapshotRevision
        || session === undefined || session.archived
        || session.generation.toString(10) !== task.sessionGeneration || session.targetId !== task.targetId) return false;
      const owner = {
        profileId: task.profileId,
        serverId: profile.serverId,
        connectionGeneration: source.snapshot.generation,
        snapshotRevision: source.snapshot.revision,
        sessionGeneration: session.generation,
        targetId: session.targetId,
        navigationRevision: source.navigationRevision ?? 0,
        ownerDocument: document
      };
      const ownsTaskFence = (): boolean => {
        const current = controllerRef.current.state;
        const currentSession = current.snapshot.sessions.find((candidate) => candidate.id === task.sessionId);
        const ownerWindow = owner.ownerDocument.defaultView;
        return ownerWindow !== null && !ownerWindow.closed
          && ownerWindow.top === ownerWindow
          && !owner.ownerDocument.body.classList.contains("modal-open")
          && owner.ownerDocument.body.dataset.appShortcutRecording !== "1"
          && owner.ownerDocument.querySelector("[data-gamepad-preview], [data-dedicated-hardware-preview]") === null
          && owner.ownerDocument.querySelector("[aria-modal='true'], [role='dialog'], [role='listbox'], [role='menu'], [role='combobox'][aria-expanded='true'], [data-morph-side]:not([inert])") === null
          && !isStartupUpdateInteractionBlocked()
          && current.ready && current.connectionState === "connected"
          && current.activeProfile?.id === owner.profileId && current.activeProfile.serverId === owner.serverId
          && current.snapshot.generation === owner.connectionGeneration
          && current.snapshot.revision === owner.snapshotRevision
          && currentSession?.generation === owner.sessionGeneration && currentSession.targetId === owner.targetId
          && !currentSession.archived;
      };
      const ownsNavigation = (): boolean => ownsTaskFence()
        && (controllerRef.current.state.navigationRevision ?? 0) === owner.navigationRevision;
      void navigateFromApplicationMenu({ kind: "session", sessionId: task.sessionId }, ownsNavigation)
        .then((navigated) => {
          if (!navigated || !task.focusWindow || focusRequestId === null || !ownsTaskFence()) return;
          void dedicatedHardwareBridge?.acknowledgeDedicatedHardwareTaskFocus({
            version: 1,
            focusRequestId,
            task
          }).catch(() => undefined);
        })
        .catch((error: unknown) => setActionError(messageOf(error, t("error.unexpected"))));
      return true;
    },
    fixedLink: (linkId) => {
      if (linkId === "product-feedback") openProductFeedback();
      else runAction(`dedicated-hardware-link:${linkId}`, () => controller.openHttpLink(JOKO_DOCUMENTATION_URL, { forceExternal: true }));
      return true;
    }
  });
  useAppShortcut("toggle-sidebar", shortcutOverrides, (event) => {
    if (shortcutBlocked(event)) return false;
    const editable = event.target instanceof Element ? event.target.closest<HTMLElement>("[contenteditable='true']") : null;
    if (editable !== null && editable.closest("[data-composer-editor='true']") === null) return false;
    setWindowNavigationOpen(!effectiveNavigationOpen);
    return true;
  });
  const ownsTaskShortcut = (event: KeyboardEvent): boolean => {
    return canOpenShortcutDialog(event) && !document.activeElement?.closest(taskShortcutOwners)
      && !event.composedPath().some(node => node instanceof Element && node.matches(taskShortcutOwners));
  };
  useAppShortcut("focus-composer", shortcutOverrides, event => {
    if (!ownsTaskShortcut(event) || event.key === "Process" || event.keyCode === 229) return false;
    return taskCommand("focus-composer", captureTaskCommandFocus(document))?.() === true;
  }, { enabled: hasTaskCommandOwner && shortcutAvailableInWindow("focus-composer") });
  useAppShortcut("open-task-new-window", shortcutOverrides, event => {
    if (!ownsTaskShortcut(event)) return false;
    return taskCommand("open-task-new-window", captureTaskCommandFocus(document))?.() === true;
  }, { enabled: hasTaskCommandOwner && shortcutAvailableInWindow("open-task-new-window") });
  useAppShortcut("copy-session-link", shortcutOverrides, event => {
    if (!ownsTaskShortcut(event)) return false;
    return taskCommand("copy-session-link", captureTaskCommandFocus(document))?.() === true;
  }, { enabled: hasTaskCommandOwner && shortcutAvailableInWindow("copy-session-link") });
  useAppShortcut("rename-task", shortcutOverrides, event => {
    if (!ownsTaskShortcut(event)) return false;
    return taskCommand("rename-task", captureTaskCommandFocus(document))?.() === true;
  }, { enabled: hasTaskCommandOwner && shortcutAvailableInWindow("rename-task") });
  useAppShortcut("toggle-right-sidebar", shortcutOverrides, event => {
    if (!toggleTaskInspector || !ownsTaskShortcut(event)) return false;
    toggleTaskInspector();
    return true;
  }, { enabled: toggleTaskInspector !== undefined });
  const requestSessionSnoozeRef = useRef<((session: SessionView) => void) | undefined>(undefined);
  const focusSidebarTaskSearch = (): boolean => {
    if (state.route.kind === "settings" || formalFilesMode) return false;
    if (!effectiveNavigationOpen) setWindowNavigationOpen(true);
    window.dispatchEvent(new Event("joko:search-tasks"));
    window.requestAnimationFrame(() => searchInputRef.current?.focus({ preventScroll: true }));
    return true;
  };
  const toggleTaskInboxView = (): boolean => {
    if (auxiliaryApplicationWindow || state.route.kind === "sharedTask") return false;
    if (state.route.kind === "taskInbox") navigateFromShortcut({ kind: "session" });
    else navigateFromShortcut({ kind: "taskInbox" });
    return true;
  };
  const jumpNextAttentionTask = (): boolean => {
    if (state.connectionState !== "connected" || auxiliaryApplicationWindow) return false;
    const candidates = state.snapshot.sessions.filter(candidate =>
      !candidate.archived && !candidate.hidden && candidate.derivationOrigin?.sideChat !== true
      && (candidate.ordinaryViewedAttention === true || candidate.state === "waiting" || candidate.state === "error")
    );
    if (candidates.length === 0) return false;
    const currentId = state.route.kind === "session" ? state.route.sessionId : undefined;
    const currentIndex = currentId === undefined ? -1 : candidates.findIndex(item => item.id === currentId);
    const next = candidates[(currentIndex + 1) % candidates.length];
    if (next === undefined || next.id === currentId) return false;
    navigateFromShortcut({ kind: "session", sessionId: next.id });
    return true;
  };
  const cycleSplitPaneFocus = (): boolean => {
    const panes = sessionSplitPanes(sessionSplitLayout.root);
    if (panes.length < 2) return false;
    const currentId = focusedSplitSessionId ?? activeSession?.id;
    const index = currentId === undefined ? -1 : panes.findIndex(pane => splitPaneId(pane) === currentId);
    const next = panes[(index + 1) % panes.length];
    if (!next || splitPaneId(next) === currentId) return false;
    focusSplitSession(splitPaneId(next));
    return true;
  };
  const openFocusedTaskFileBrowser = (): boolean => {
    const task = focusedCommandTask(state, captureTaskCommandFocus(document)) ?? (state.route.kind === "session" ? activeSession : undefined);
    if (!task || task.archived || task.hidden) return false;
    const target = state.snapshot.targets.find(candidate => candidate.id === task.targetId);
    if (!target || target.archived) return false;
    navigateFromShortcut({ kind: "files", sessionId: task.id });
    return true;
  };
  const toggleFocusedTaskMute = (): boolean => {
    const owner = state.activeProfile?.serverId;
    const task = focusedCommandTask(state, captureTaskCommandFocus(document));
    if (!owner || !task) return false;
    toggleSessionNotificationMuted(owner, task.id);
    return true;
  };
  const triggerFocusedTaskSnooze = (): boolean => {
    const task = focusedCommandTask(state, captureTaskCommandFocus(document));
    if (!task || requestSessionSnoozeRef.current === undefined) return false;
    requestSessionSnoozeRef.current(task);
    return true;
  };
  useAppShortcut("search-tasks", shortcutOverrides, (event) => {
    if (shortcutBlocked(event)) return false;
    return focusSidebarTaskSearch();
  });
  useAppShortcut("toggle-inbox", shortcutOverrides, (event) => {
    if (shortcutBlocked(event) || !canOpenShortcutDialog(event)) return false;
    return toggleTaskInboxView();
  });
  useAppShortcut("session-prev", shortcutOverrides, (event) => {
    if (shortcutBlocked(event) || !canOpenShortcutDialog(event)) return false;
    dispatchApplicationInputCommand("previous-task");
    return true;
  });
  useAppShortcut("session-next", shortcutOverrides, (event) => {
    if (shortcutBlocked(event) || !canOpenShortcutDialog(event)) return false;
    dispatchApplicationInputCommand("next-task");
    return true;
  });
  useAppShortcut("session-next-attention", shortcutOverrides, (event) => {
    if (shortcutBlocked(event) || !canOpenShortcutDialog(event)) return false;
    return jumpNextAttentionTask();
  });
  useAppShortcut("open-model-picker", shortcutOverrides, (event) => {
    if (shortcutBlocked(event) || !canOpenShortcutDialog(event)) return false;
    return dispatchAppInputOwnedCommand(document, "open-model-picker");
  });
  useAppShortcut("toggle-plan-mode", shortcutOverrides, (event) => {
    if (!ownsTaskShortcut(event)) return false;
    return dispatchAppInputOwnedCommand(document, "toggle-plan");
  });
  useAppShortcut("toggle-fast-mode", shortcutOverrides, (event) => {
    if (!ownsTaskShortcut(event)) return false;
    return dispatchAppInputOwnedCommand(document, "toggle-fast");
  });
  useAppShortcut("increase-reasoning-effort", shortcutOverrides, (event) => {
    if (!ownsTaskShortcut(event)) return false;
    return dispatchAppInputOwnedCommand(document, "effort-increase");
  });
  useAppShortcut("decrease-reasoning-effort", shortcutOverrides, (event) => {
    if (!ownsTaskShortcut(event)) return false;
    return dispatchAppInputOwnedCommand(document, "effort-decrease");
  });
  useAppShortcut("archive-or-complete-task", shortcutOverrides, (event) => {
    if (!ownsTaskShortcut(event)) return false;
    return dispatchAppInputOwnedCommand(document, "archive-task");
  });
  useAppShortcut("snooze-task", shortcutOverrides, (event) => {
    if (!ownsTaskShortcut(event)) return false;
    return triggerFocusedTaskSnooze();
  });
  useAppShortcut("edit-task-tags", shortcutOverrides, (event) => {
    if (!ownsTaskShortcut(event)) return false;
    return dispatchAppInputOwnedCommand(document, "edit-task-tags");
  });
  useAppShortcut("delete-task", shortcutOverrides, (event) => {
    if (!ownsTaskShortcut(event)) return false;
    return dispatchAppInputOwnedCommand(document, "delete-task");
  });
  useAppShortcut("toggle-task-pin", shortcutOverrides, (event) => {
    if (!ownsTaskShortcut(event)) return false;
    return dispatchAppInputOwnedCommand(document, "toggle-pin");
  });
  useAppShortcut("toggle-task-mute", shortcutOverrides, (event) => {
    if (!ownsTaskShortcut(event)) return false;
    return toggleFocusedTaskMute();
  });
  useAppShortcut("fork-task", shortcutOverrides, (event) => {
    if (!ownsTaskShortcut(event)) return false;
    return dispatchAppInputOwnedCommand(document, "fork-task");
  });
  useAppShortcut("toggle-review-tab", shortcutOverrides, (event) => {
    if (!ownsTaskShortcut(event)) return false;
    dispatchApplicationInputCommand("toggle-review-tab");
    return true;
  });
  useAppShortcut("open-file-browser", shortcutOverrides, (event) => {
    if (shortcutBlocked(event) || !canOpenShortcutDialog(event)) return false;
    return openFocusedTaskFileBrowser();
  });
  useAppShortcut("switch-split-pane", shortcutOverrides, (event) => {
    if (shortcutBlocked(event) || !canOpenShortcutDialog(event)) return false;
    return cycleSplitPaneFocus();
  });
  useAppShortcut("open-browser-tab", shortcutOverrides, (event) => {
    if (!ownsTaskShortcut(event)) return false;
    dispatchApplicationInputCommand("open-browser-tab");
    return true;
  });
  useEffect(() => {
    if (auxiliaryApplicationWindow || typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.repeat || event.isComposing || isStartupUpdateInteractionBlocked() || vimOwnsShortcut(event)
        || document.body.dataset.appShortcutRecording === "1" || !canOpenShortcutDialog(event)) return;
      for (const [id, override] of Object.entries(shortcutOverrides)) {
        if (!isPartnerShortcutId(id) || override === undefined || override === null) continue;
        if (!matchesAppShortcutEvent(event, override)) continue;
        const partnerId = partnerIdFromShortcut(id);
        event.preventDefault();
        event.stopPropagation();
        navigateFromShortcut({ kind: "session", partnerId });
        return;
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [auxiliaryApplicationWindow, shortcutOverrides]);
  useAppShortcut("open-settings", shortcutOverrides, (event) => {
    if (shortcutBlocked(event)) return false;
    navigateFromShortcut({ kind: "settings" });
    return true;
  });
  useAppShortcut("close-tab-or-window", shortcutOverrides, (event) => {
    if (shortcutBlocked(event) || (shortcutInspectorOpen && !inspectorDetached)) return false;
    const desktop = window.jokoDesktop;
    if (currentAppShortcutPlatform() !== "darwin" || desktop === undefined) return false;
    void desktop.window.close().catch(() => undefined);
    return true;
  });
  useAppShortcut("zoom-in", shortcutOverrides, (event) => {
    if (shortcutBlocked(event) || zoomShortcutBlockedTarget(event.target)) return false;
    applicationMenuCommandQueue.handle("zoom-in");
    return true;
  }, { stopImmediate: true });
  useAppShortcut("zoom-out", shortcutOverrides, (event) => {
    if (shortcutBlocked(event) || zoomShortcutBlockedTarget(event.target)) return false;
    applicationMenuCommandQueue.handle("zoom-out");
    return true;
  }, { stopImmediate: true });
  useAppShortcut("zoom-reset", shortcutOverrides, (event) => {
    if (shortcutBlocked(event) || zoomShortcutBlockedTarget(event.target)) return false;
    applicationMenuCommandQueue.handle("zoom-reset");
    return true;
  }, { stopImmediate: true });

  useSessionSwitchShortcut("switch-session-1", 0, controller, state.route, effectiveNavigationOpen, shortcutOverrides);
  useSessionSwitchShortcut("switch-session-2", 1, controller, state.route, effectiveNavigationOpen, shortcutOverrides);
  useSessionSwitchShortcut("switch-session-3", 2, controller, state.route, effectiveNavigationOpen, shortcutOverrides);
  useSessionSwitchShortcut("switch-session-4", 3, controller, state.route, effectiveNavigationOpen, shortcutOverrides);
  useSessionSwitchShortcut("switch-session-5", 4, controller, state.route, effectiveNavigationOpen, shortcutOverrides);
  useSessionSwitchShortcut("switch-session-6", 5, controller, state.route, effectiveNavigationOpen, shortcutOverrides);
  useSessionSwitchShortcut("switch-session-7", 6, controller, state.route, effectiveNavigationOpen, shortcutOverrides);
  useSessionSwitchShortcut("switch-session-8", 7, controller, state.route, effectiveNavigationOpen, shortcutOverrides);
  useSessionSwitchShortcut("switch-session-9", 8, controller, state.route, effectiveNavigationOpen, shortcutOverrides);

  const applicationMenuFeedback = applicationMenuNotice === undefined ? null : (
    <div className="extension-notifications" aria-live="assertive" aria-relevant="additions removals">
      <div className="extension-notification" role="status" key={`application-menu-${applicationMenuNotice.id}`}>
        <Bell aria-hidden="true" />
        <span className="extension-notification__body">{t(applicationMenuNotice.key, applicationMenuNotice.values)}</span>
        <IconButton label={t("common.dismiss")} onClick={() => setApplicationMenuNotice(undefined)}><X aria-hidden="true" /></IconButton>
      </div>
    </div>
  );
  const retryMessageDeepLink = retryableMessageDeepLinkKey !== undefined
    && retryableMessageDeepLinkKey === currentMessageDeepLinkRef.current
    && activeSession !== undefined
    && state.route.kind === "session"
    && state.route.messageId !== undefined
    && state.route.messageEventId === undefined
    ? (): void => {
        failedMessageDeepLinkRef.current = undefined;
        setRetryableMessageDeepLinkKey(undefined);
        setActionError(undefined);
        messageDeepLinkHistorySearchRef.current = {
          key: retryableMessageDeepLinkKey,
          seenCursors: new Set(),
          pageRequests: 0
        };
        void requestTimelineHistoryPage(
          activeSession.id,
          state.snapshot.generation,
          activeTimelineHistoryRevision,
          undefined,
          true
        );
      }
    : undefined;
  const actionErrorFeedback = actionError === undefined ? null : (
    <ErrorBanner
      message={localizeWorktreeRestoreMessage(actionError, state.effectiveLocale)}
      retryLabel={t("common.retry")}
      dismissLabel={t("common.dismiss")}
      onRetry={retryMessageDeepLink}
      onClose={() => {
        setRetryableMessageDeepLinkKey(undefined);
        setActionError(undefined);
      }}
    />
  );
  const aboutRequested = typeof window !== "undefined" && /^#\/settings\/about(?:[/?#]|$)/u.test(window.location.hash);
  const standaloneAboutRequested = aboutRequested && (
    !state.ready
    || state.activeProfile === undefined
    || state.connectionState === "disconnected"
    || (state.connectionState === "connecting" && state.snapshot.revision === 0n)
    || (state.snapshot.revision === 0n && state.connectionState !== "connected")
  );

  if (standaloneAboutRequested) return <>
    {applicationMenuFeedback}
    {actionErrorFeedback !== null && <div className="app-banners">{actionErrorFeedback}</div>}
    <AppErrorBoundary
      scope="route"
      resetKey={routeErrorBoundaryKey("settings")}
      resetAfterNavigation
      onBackToTasks={() => controller.navigate({ kind: "session" })}
    >
      <Suspense fallback={<RouteLoading label={t("common.loading")} />}><StandaloneAboutPage snapshot={state.snapshot} t={t} /></Suspense>
    </AppErrorBoundary>
  </>;
  if (!state.ready) return <>{applicationMenuFeedback}{actionErrorFeedback !== null && <div className="app-banners">{actionErrorFeedback}</div>}<LoadingScreen label={t("common.loading")} body={t("app.openingState")} /></>;
  if (partnerApplicationWindow) {
    const owner = state.partnerWindowOwner;
    if (owner === undefined || !partnerWindowMatchesProfile(owner, state.activeProfile)
      || state.connectionState === "disconnected" || state.error !== undefined && state.connectionState !== "connected") {
      return <main className="empty-session-page"><EmptyState icon={<AlertTriangle />} title={t("partners.unavailable")}
        body={state.error ?? t("nav.linkedTaskUnavailable")} /></main>;
    }
    const activated = owner.kind === "private"
      ? state.route.kind === "session" && state.route.partnerId === owner.conversationId && state.route.profileId === owner.profileId
      : state.route.kind === "partners" && state.route.groupId === owner.conversationId && state.route.profileId === owner.profileId;
    if (!activated || state.connectionState !== "connected" || state.connectionGeneration !== state.partnerWindowConnectionGeneration) return state.error === undefined
      ? <LoadingScreen label={t("common.loading")} body={t("connection.connecting")} />
      : <main className="empty-session-page"><EmptyState icon={<AlertTriangle />} title={t("partners.unavailable")} body={state.error} /></main>;
  }
  if (deviceReview) return <DeviceAuthorizationReview key={deviceReview.requestId} controller={controller} review={deviceReview} t={t} onClose={() => setDeviceReview(undefined)} />;
  if (deviceInvitation) return <><Button onClick={() => setDeviceInvitation(undefined)}>{t('common.cancel')}</Button><ConnectionScreen
    controller={{ ...controller, state: { ...state, initialMode: 'pair' },
      connectSavedInvitation: controller.connectSavedInvitation && (async (...args) => { await controller.connectSavedInvitation!(...args); setDeviceInvitation(undefined); }), deviceAuthorization: controller.deviceAuthorization && {
      ...controller.deviceAuthorization, finish: async (signal, automatic) => { await controller.deviceAuthorization!.finish(signal, automatic); setDeviceInvitation(undefined); }
    } }} initialInvitation={deviceInvitation} t={t} /></>;
  if (state.activeProfile === undefined || state.connectionState === "disconnected") return <>{applicationMenuFeedback}{actionErrorFeedback !== null && <div className="app-banners">{actionErrorFeedback}</div>}<ConnectionScreen controller={controller} t={t} /></>;
  if (state.connectionState === "connecting" && state.snapshot.revision === 0n) return <>{applicationMenuFeedback}{actionErrorFeedback !== null && <div className="app-banners">{actionErrorFeedback}</div>}<ConnectingScreen controller={controller} t={t} /></>;
  if (state.snapshot.revision === 0n && state.connectionState !== "connected") {
    const cached = offlineInbox.coldSources;
    return <>{applicationMenuFeedback}{actionErrorFeedback !== null && <div className="app-banners">{actionErrorFeedback}</div>}
      {cached && state.route.kind === "taskInbox" ? <Suspense fallback={<LoadingScreen label={t("common.loading")} body={t("inbox.title")} />}>
        <ColdTaskInboxPage key={offlineInbox.owner} t={t} locale={state.effectiveLocale}
          sources={cached.map(row => ({ ...row, session: offlineInbox.project(row.session) }))}
          pendingEntries={offlineInbox.entries} onCancel={id => runAction("inbox-cancel:" + id, () => offlineInbox.cancel(id))}
          onQueue={(session, choice) => runAction("offline-inbox:" + session.id, () => offlineInbox.queue(session, choice))}
          onBack={() => controller.navigate({ kind: "session" })} />
      </Suspense> : <UnavailableScreen controller={controller} t={t} error={state.error}
        onOpenInbox={cached ? () => controller.navigate({ kind: "taskInbox" }) : undefined} />}</>;
  }

  const preferredNavigation = auxiliaryApplicationWindow ? sessionWindowNavigation : {
    mode: state.preferences.navigationMode,
    width: state.preferences.navigationWidth
  } as const;
  const navigationMode = navigationDrag?.mode ?? preferredNavigation.mode;
  const navigationWidth = navigationDrag?.visualWidth ?? navigationVisualWidth(preferredNavigation);
  const navigationOpen = navigationMode !== "hidden";
  const settingsRoute = state.route.kind === "settings";
  const shellNavigationOpen = navigationOpen && !settingsRoute && !visibility.hidden.has("sidebar");
  const creatingNewSession = state.route.kind === "newSession";
  const commandKey = JSON.stringify([commandOwner, state.navigationRevision, state.route.kind, activeSession?.id, activeSession?.generation.toString()]);
  const openCommandRoute = (route: { kind: "newSession" } | { kind: "settings" }) => {
    const source = window.location.hash;
    runAction("command:" + route.kind, async () => {
      await navigateFromApplicationMenu(route, () => {
        const current = controllerRef.current.state;
        return commandOwner !== undefined && authenticatedConnectionKey(current) === commandOwner
          && current.navigationRevision === state.navigationRevision && current.sessionAccess === undefined
          && current.taskSource?.kind !== "joined" && current.route.kind === state.route.kind && window.location.hash === source;
      });
    });
  };
  const zoomCommand = (id: "zoom-in" | "zoom-out" | "zoom-reset", intent: WindowZoomIntent) =>
    windowZoomAfterIntent(state.preferences.windowZoom, intent) === state.preferences.windowZoom
      ? t("commandPalette.zoomUnchanged") : () => applicationMenuCommandQueue.handle(id);
  const visitCommand = (visit: typeof previousVisit) => visit && accessibleHistoryIds.has(visit.id)
    ? () => { visitTask(visit); } : t("commandPalette.noHistory");
  const focusedPaletteTask = (focus: TaskCommandFocus | undefined) => focusedCommandTask(state, focus);
  const taskScopedCommand = (
    focus: TaskCommandFocus | undefined,
    run: (task: SessionView) => void
  ): (() => void) | null => {
    const task = focusedPaletteTask(focus);
    if (!task || !focus) return null;
    return () => {
      const current = controllerRef.current;
      const active = captureTaskCommandFocus(document);
      if (current.isMachineRouteHandoffPending?.() || !active || active.sessionId !== focus.sessionId
        || active.generation !== focus.generation || authenticatedConnectionKey(current.state) !== commandOwner
        || current.state.navigationRevision !== state.navigationRevision) return;
      const original = focusedCommandTask(current.state, focus);
      if (original?.targetId === task.targetId && original.backendId === task.backendId) run(original);
    };
  };
  const windowCommands: WindowCommands = {
    "new-maker": creatingNewSession ? t("commandPalette.alreadyOpen") : () => openCommandRoute({ kind: "newSession" }),
    "open-settings": settingsRoute ? t("commandPalette.alreadyOpen") : () => openCommandRoute({ kind: "settings" }),
    "toggle-sidebar": settingsRoute || formalFilesMode ? t("commandPalette.sidebarUnavailable") : () => setWindowNavigationOpen(!effectiveNavigationOpen),
    "toggle-right-sidebar": toggleTaskInspector ?? t("commandPalette.sidebarUnavailable"),
    "toggle-inbox": () => { toggleTaskInboxView(); },
    "search-tasks": settingsRoute || formalFilesMode ? t("commandPalette.sidebarUnavailable") : () => { focusSidebarTaskSearch(); },
    "session-next-attention": () => { jumpNextAttentionTask(); },
    "open-terminal": { forTask: focus => taskScopedCommand(focus, () => dispatchApplicationInputCommand("open-terminal")) },
    "toggle-review-tab": { forTask: focus => taskScopedCommand(focus, () => dispatchApplicationInputCommand("toggle-review-tab")) },
    "open-file-browser": {
      forTask: focus => {
        const task = focusedPaletteTask(focus);
        if (!task) return null;
        const target = state.snapshot.targets.find(candidate => candidate.id === task.targetId);
        return target && !target.archived ? () => navigateFromShortcut({ kind: "files", sessionId: task.id }) : null;
      }
    },
    "open-browser-tab": { forTask: focus => taskScopedCommand(focus, () => dispatchApplicationInputCommand("open-browser-tab")) },
    "switch-split-pane": sessionSplitPanes(sessionSplitLayout.root).length >= 2 ? () => { cycleSplitPaneFocus(); } : null,
    "archive-or-complete-task": { forTask: focus => taskScopedCommand(focus, () => { dispatchAppInputOwnedCommand(document, "archive-task"); }) },
    "snooze-task": { forTask: focus => taskScopedCommand(focus, task => { requestSessionSnoozeRef.current?.(task); }) },
    "edit-task-tags": { forTask: focus => taskScopedCommand(focus, task => setTaskTagSessionId(task.id)) },
    "delete-task": { forTask: focus => taskScopedCommand(focus, () => { dispatchAppInputOwnedCommand(document, "delete-task"); }) },
    "toggle-task-pin": { forTask: focus => taskScopedCommand(focus, () => { dispatchAppInputOwnedCommand(document, "toggle-pin"); }) },
    "toggle-task-mute": { forTask: focus => taskScopedCommand(focus, task => { toggleSessionNotificationMuted(state.activeProfile?.serverId, task.id); }) },
    "fork-task": { forTask: focus => taskScopedCommand(focus, () => { dispatchAppInputOwnedCommand(document, "fork-task"); }) },
    "copy-conversation-markdown": { forTask: focus => taskScopedCommand(focus, () => { dispatchAppInputOwnedCommand(document, "copy-conversation-markdown"); }) },
    "open-model-picker": { forTask: focus => creatingNewSession ? () => { dispatchAppInputOwnedCommand(document, "open-model-picker"); } : taskScopedCommand(focus, () => { dispatchAppInputOwnedCommand(document, "open-model-picker"); }) },
    "toggle-plan-mode": { forTask: focus => taskScopedCommand(focus, () => { dispatchAppInputOwnedCommand(document, "toggle-plan"); }) },
    "toggle-fast-mode": { forTask: focus => taskScopedCommand(focus, () => { dispatchAppInputOwnedCommand(document, "toggle-fast"); }) },
    "increase-reasoning-effort": { forTask: focus => taskScopedCommand(focus, () => { dispatchAppInputOwnedCommand(document, "effort-increase"); }) },
    "decrease-reasoning-effort": { forTask: focus => taskScopedCommand(focus, () => { dispatchAppInputOwnedCommand(document, "effort-decrease"); }) },
    "open-task-new-window": { forTask: focus => taskCommand("open-task-new-window", focus) ?? t("common.unavailable") },
    "copy-session-link": { forTask: focus => taskCommand("copy-session-link", focus) ?? t("common.unavailable") },
    "rename-task": { forTask: focus => taskCommand("rename-task", focus) ?? t("common.unavailable") },
    "focus-composer": { forTask: focus => taskCommand("focus-composer", focus) ?? t("common.unavailable") },
    "session-history-back": visitCommand(previousVisit),
    "session-history-forward": visitCommand(nextVisit),
    "zoom-in": zoomCommand("zoom-in", "increase"),
    "zoom-out": zoomCommand("zoom-out", "decrease"),
    "zoom-reset": zoomCommand("zoom-reset", "reset")
  };
  const renderTaskPalette = (scope: PaletteTaskScope, navigation?: PaletteProjectNavigation) => commandOwner === undefined
    || explicitSessionOwnerPending || backgroundTaskPending ? null : <GlobalCommandPalette
    key={`${commandKey}:mixed`} actions={windowCommands} overrides={shortcutOverrides} t={t}
    extensionCommands={extensionViewCommands.available} onFocusCapture={extensionViewCommands.capture}
    projects={{
      inbox: state.preferences.sidebarDisplayPreferences.listMode === "inbox",
      searchOnly: project => navigation !== undefined && (project.remote || !navigation.canReveal(project.targetId)),
      list: () => paletteProjects(state, scope),
      contains: key => paletteProjects(controllerRef.current.state, scope).some(project => project.key === key),
      open: (project, stillVisible) => {
        const isCurrent = () => {
          const current = controllerRef.current.state;
          return authenticatedConnectionKey(current) === commandOwner && current.navigationRevision === state.navigationRevision
            && current.route.kind === state.route.kind && current.sessionAccess === undefined && current.taskSource?.kind !== "joined"
            && stillVisible();
        };
        const current = controllerRef.current;
        if (current.isMachineRouteHandoffPending?.() || !isCurrent()) return false;
        if (navigation) {
          if (project.remote || !navigation.canReveal(project.targetId)) return false;
          if (navigationMode !== "expanded") setNavigationMode("expanded");
          navigation.reveal(project.targetId, isCurrent);
          return true;
        }
        const latest = paletteProjects(current.state, scope).find(candidate => candidate.key === project.key);
        if (!latest || latest.latestSessionId !== project.latestSessionId || latest.latestSessionGeneration !== project.latestSessionGeneration) return false;
        if (project.remote) {
          if (project.latestSessionId !== undefined && project.latestSessionGeneration !== undefined) {
            runAction("open-machine-project:" + project.profileId + ":" + project.latestSessionId, () =>
              current.openMachineSession(project.profileId, project.latestSessionId!, {
                serverId: project.serverId, expectedGeneration: project.latestSessionGeneration!, openAtLatest: true, isCurrent
              }));
            return true;
          }
          return false;
        }
        const targetRoute = project.latestSessionId !== undefined
          ? ({ kind: "session" as const, sessionId: project.latestSessionId, openAtLatest: true as const })
          : ({ kind: "newSession" as const, targetId: project.targetId });
        if (state.route.kind === "files") {
          void navigateFromApplicationMenu(targetRoute, isCurrent);
        } else {
          messageJumpGenerationRef.current += 1;
          setTimelineFocusRequest(undefined);
          setSearchTimelineWindow(undefined);
          current.navigate(targetRoute, { isCurrent });
        }
        return true;
      }
    }}
    tasks={{
      devices: () => paletteDevices(state),
      list: () => paletteTasks(state, scope),
      contains: key => paletteTasks(controllerRef.current.state, scope).some(task => task.key === key),
      open: (task, stillVisible) => {
        const isCurrent = () => {
          const current = controllerRef.current.state;
          return authenticatedConnectionKey(current) === commandOwner && current.navigationRevision === state.navigationRevision
            && current.route.kind === state.route.kind && current.sessionAccess === undefined && current.taskSource?.kind !== "joined"
            && stillVisible();
        };
        const current = controllerRef.current;
        if (current.isMachineRouteHandoffPending?.() || !isCurrent()) return false;
        if (task.remote) {
          runAction("open-machine-session:" + task.profileId + ":" + task.sessionId, () =>
            current.openMachineSession(task.profileId, task.sessionId, {
              serverId: task.serverId, expectedGeneration: task.generation, openAtLatest: true, isCurrent
            }));
        } else if (state.route.kind === "files") {
          void navigateFromApplicationMenu({ kind: "session", sessionId: task.sessionId, openAtLatest: true }, isCurrent);
        } else {
          messageJumpGenerationRef.current += 1;
          setTimelineFocusRequest(undefined);
          setSearchTimelineWindow(undefined);
          current.navigate({ kind: "session", sessionId: task.sessionId, openAtLatest: true }, { isCurrent });
        }
        return true;
      }
    }} />;
  const inspectorOpen = state.preferences.inspectorOpen && state.route.kind === "session" && activeSession !== undefined && activeReviewerRun === undefined;
  const inspectorAttached = inspectorOpen && !inspectorDetached;
  const openInspector = (): void => {
    if (!inspectorDetached) {
      void controller.setInspectorOpen(true);
      return;
    }
    runAction("inspector-activate", async () => {
      if (!await activateDetachedInspectorWindow(window.jokoDesktop)) {
        throw new Error(t("inspector.detachUnavailable"));
      }
    });
  };
  const closeNavigation = (): void => { if (window.matchMedia("(max-width: 980px)").matches) setWindowNavigationOpen(false); };
  const setNavigationMode = (mode: NavigationMode): void => {
    setWindowNavigationLayout({ mode, width: preferredNavigation.width });
  };
  const beginNavigationResize = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0 || navigationMode === "hidden") return;
    event.preventDefault();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      return;
    }
    const next = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: navigationWidth,
      visualWidth: navigationWidth,
      mode: navigationMode
    };
    navigationDragRef.current = next;
    setNavigationDrag(next);
  };
  const moveNavigationResize = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = navigationDragRef.current;
    if (drag === undefined || drag.pointerId !== event.pointerId) return;
    const visualWidth = clampNavigationDragWidth(drag.startWidth + event.clientX - drag.startX);
    const next = { ...drag, visualWidth, mode: navigationModeForDragWidth(visualWidth) };
    navigationDragRef.current = next;
    setNavigationDrag(next);
  };
  const finishNavigationResize = (event: ReactPointerEvent<HTMLDivElement>, cancelled = false): void => {
    const drag = navigationDragRef.current;
    if (drag === undefined || drag.pointerId !== event.pointerId) return;
    // Clear synchronously before releasePointerCapture emits
    // lostpointercapture so that the cancel path cannot overwrite the last
    // pointer frame or leave the shell in its dragging presentation.
    navigationDragRef.current = undefined;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    setNavigationDrag(undefined);
    if (!cancelled) setWindowNavigationLayout(finalizeNavigationDrag(drag.visualWidth, preferredNavigation.width));
  };
  const handleNavigationResizeKey = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const next = navigationLayoutForResizeKey(preferredNavigation, event.key, event.shiftKey);
    if (next === undefined) return;
    event.preventDefault();
    setWindowNavigationLayout(next);
  };
  const routeBoundaryKey = routeErrorBoundaryKey(
    state.route.kind,
    state.route.kind === "session" || state.route.kind === "files"
      ? state.route.sessionId
      : state.route.kind === "extensionMainView" ? state.route.extensionId : undefined
  );
  const shellOverlays = <>
    <VisionBridgeToasts t={t} />
    {!auxiliaryApplicationWindow && state.route.kind !== "settings" && controller.setupMigration?.firstPreview &&
      <Suspense fallback={null}><FirstSetupPreview locale={controller.state.effectiveLocale} key={controller.setupMigration.owner} api={controller.setupMigration} t={t} /></Suspense>}
    {state.extensionNotifications.length > 0 && (
      <div className="extension-notifications" aria-relevant="additions removals">
        {state.extensionNotifications.map((notification) => {
          const NotificationIcon = notification.kind === "error"
            ? CircleAlert
            : notification.kind === "warning"
              ? AlertTriangle
              : notification.kind === "info" ? Info : Bell;
          const severityLabel = notification.kind === "error"
            ? t("extension.notification.error")
            : notification.kind === "warning"
              ? t("extension.notification.warning")
              : notification.kind === "info"
                ? t("extension.notification.info")
                : t("extension.notification.unknown");
          return (
            <div
              className={cx("extension-notification", `is-${notification.kind}`)}
              data-notification-kind={notification.kind}
              role={notification.kind === "error" ? "alert" : "status"}
              aria-atomic="true"
              key={notification.eventId}
            >
              <NotificationIcon aria-hidden="true" />
              <button type="button" className="extension-notification__body" onClick={() => controller.navigate({ kind: "session", sessionId: notification.sessionId })}>
                <span className="sr-only">{severityLabel}: </span>{notification.text}
              </button>
              <IconButton label={t("common.dismiss")} onClick={() => controller.dismissExtensionNotification(notification.eventId)}><X aria-hidden="true" /></IconButton>
            </div>
          );
        })}
      </div>
    )}
    <div className="app-banners">
      {!auxiliaryApplicationWindow && <ComputerDriverNotice controller={controller} t={t} />}
      {connectionOwner && !state.sessionAccess && state.taskSource?.kind !== "joined" && !state.machineRouteHandoffPending
        && <MergedTaskArchive key={connectionOwner} controller={controller} t={t} runAction={runAction}
          viewed={activeSession && !directedBackgroundTask
            ? [activeSession.id, ...(state.route.kind === "session" ? sessionSplitSessionIds(sessionSplitLayout) : [])]
            : []} />}
      {layoutNotice !== undefined && <div className="offline-banner" role="status"><span>{layoutNotice}</span><IconButton label={t("common.dismiss")} onClick={() => setLayoutNotice(undefined)}><X aria-hidden="true" /></IconButton></div>}
      {state.connectionState === "offline" && <div className="offline-banner" role="status"><AlertTriangle aria-hidden="true" /><span>{t("error.offline")}</span><Button tone="ghost" onClick={() => runAction("refresh", controller.refresh)}><RefreshCcw aria-hidden="true" />{t("common.refresh")}</Button></div>}
      {state.snapshot.server.health === "degraded" && <div className="degraded-banner" role="status"><ServerCrash aria-hidden="true" /><span>{t("app.degraded")}</span></div>}
      {state.error !== undefined && <ErrorBanner message={localizeWorktreeRestoreMessage(state.error, state.effectiveLocale)} retryLabel={t("common.retry")} onRetry={() => runAction("refresh", controller.refresh)} />}
      {actionErrorFeedback}
      {backgroundInteraction !== undefined && <div className="pending-interaction-banner" role="status"><Bell aria-hidden="true" /><span>{t("interaction.pendingElsewhere")}</span><Button tone="ghost" onClick={() => controller.navigate({ kind: "session", sessionId: backgroundInteraction.sessionId })}>{t("interaction.openTask")}</Button></div>}
      {busyAction !== undefined && <div className="action-progress" role="status"><Spinner label={t("common.working")} /><span>{t("app.applyingChange")}</span></div>}
    </div>
  </>;
  const renderActiveSessionPane = (embeddedInFiles: boolean): JSX.Element | null => activeSession === undefined ? null : (
    <SessionPane
      controller={controller}
      session={activeSession}
      target={activeTarget}
      backend={activeBackend}
      reviewReadOnly={activeReviewerRun !== undefined}
      presentation={embeddedInFiles ? "filesRail" : "standard"}
      composerAutoFocus={!embeddedInFiles}
      models={state.snapshot.models}
      timeline={activeTimeline}
      timelineUnloadedGapBefore={searchHistoryGapBefore}
      timelineHasEarlier={activeHistory === undefined || !activeHistory.initialized || activeHistory.nextBeforeCursor !== undefined}
      timelineHistoryLoading={activeHistory?.loading ?? state.connectionState === "connected"}
      timelineHistoryError={activeHistory?.error}
      onLoadEarlierTimeline={loadEarlierTimeline}
      latestNavigation={state.route.kind === "session" && state.route.openAtLatest && state.route.sessionId === activeSession.id
        && state.route.profileId === state.activeProfile?.id ? state.navigationRevision : undefined}
      timelineFocusRequest={timelineFocusRequest !== undefined
        && timelineFocusRequest.profileId === state.activeProfile?.id
        && timelineFocusRequest.sessionId === activeSession.id
        && timelineFocusRequest.generation === state.snapshot.generation
        && timelineFocusRequest.historyRevision === activeTimelineHistoryRevision
        ? timelineFocusRequest
        : undefined}
      extensionWidgets={activeExtensionWidgets}
      extensionStatuses={activeExtensionStatuses}
      queue={state.snapshot.queue}
      queueControl={state.snapshot.queueControls.find((control) => control.sessionId === activeSession.id)}
      workspace={activeWorkspace}
      extraDirectories={state.snapshot.extraDirectories}
      resources={state.snapshot.resources}
      commandRefreshSignal={state.snapshot.commands}
      interaction={activeInteractions[0]}
      remainingInteractions={Math.max(0, activeInteractions.length - 1)}
      navigationOpen={embeddedInFiles || navigationOpen}
      inspectorOpen={embeddedInFiles ? false : inspectorAttached}
      inspectorAvailable={!embeddedInFiles}
      selectionQuoteInsertion={fileSelectionQuoteInsertion?.sessionId === activeSession.id ? fileSelectionQuoteInsertion : undefined}
      onSelectionQuoteInsertionApplied={consumeFileSelectionQuote}
      attachmentInsertion={fileAttachmentInsertion?.sessionId === activeSession.id ? fileAttachmentInsertion : undefined}
      objectiveDialogHandoff={activeObjectiveDialogHandoff}
      onObjectiveDialogHandoffHandled={(requestId) => setObjectiveDialogHandoff((current) => current?.id === requestId ? undefined : current)}
      t={t}
      runAction={runAction}
      onOpenNavigation={() => { if (!embeddedInFiles) setWindowNavigationOpen(true); }}
      onOpenInspector={() => { if (!embeddedInFiles && activeReviewerRun === undefined) openInspector(); }}
      onOpenSubagent={embeddedInFiles || activeReviewerRun !== undefined ? undefined : (runId) => {
        setInspectorSubagentFocusRequest({ sessionId: activeSession.id, runId, requestId: ++inspectorSubagentFocusRequestIdRef.current });
        openInspector();
      }}
      onOpenTurnReview={embeddedInFiles || activeReviewerRun !== undefined ? undefined : (changeSetId, selectedPath) => {
        setInspectorTurnReviewFocusRequest(createInspectorTurnReviewRequest(
          ++inspectorTurnReviewFocusRequestIdRef.current,
          activeSession.id,
          changeSetId,
          selectedPath
        ));
        openInspector();
      }}
      onRename={() => requestRename(activeSession)}
      onManageTaskTags={() => setTaskTagSessionId(activeSession.id)}
      onPin={() => runAction(`pin:${activeSession.id}`, () => controller.pinSession(activeSession.id, !activeSession.pinned))}
      onArchive={() => requestArchiveSession(activeSession)}
      onPrefetchRemoval={() => prefetchRemoval(activeSession)}
      onDelete={() => requestDeleteSessions([activeSession])}
      onMoveSessionProject={directedBackgroundTask ? undefined : (placement) => moveTaskToProject(activeSession, placement)}
      onCopyToAnotherNode={directedBackgroundTask || controller.taskCopy === undefined || !taskCopySourceSupported(activeSession, state.snapshot) ? undefined : () => {
        setTaskCopyRequest({ owner: controller.taskCopy!.owner, session: activeSession });
      }}
      onOpenProjectSettings={directedBackgroundTask ? undefined : (projectId) => controller.navigate({ kind: "projects", projectId })}
      movingSessionProject={movingSessionProjectIds.has(activeSession.id)}
      onCopyTaskLink={directedBackgroundTask ? undefined : () => copyTaskLink(activeSession)}
      onExportPortableSession={() => setPortableExportSession(activeSession)}
      onSplitSession={directedBackgroundTask ? undefined : (side) => {
        const anchor = focusedSplitSessionId ?? activeSession.id;
        addSessionToSplit(activeSession.id, anchor, side);
      }}
      onOpenSessionWindow={directedBackgroundTask ? undefined : () => openTaskWindow(activeSession)}
      onProductFeedback={!productFeedbackBridge || activeSession.remoteWorkspace || activeSession.archived || directedBackgroundTask
        ? undefined : () => navigateFromShortcut({ kind: "productFeedback", sessionId: activeSession.id })}
      onSideChatOpened={(sourceSessionId, childId) => addSessionToSplit(childId, sourceSessionId, "right")}
    />
  );
  const focusSplitSession = (sessionId: string): void => {
    setFocusedSplitSessionId(sessionId);
    if (sessionSplitPanes(sessionSplitLayout.root).some(pane => pane.conversation && splitPaneId(pane) === sessionId)) return;
    if (state.route.kind !== "session" || state.route.sessionId !== sessionId) {
      controller.navigate({ kind: "session", sessionId });
    }
  };
  const addSessionToSplit = (target: string | SplitConversation, anchorSessionId: string, side: SessionSplitSide): void => {
    const panes = sessionSplitPanes(sessionSplitLayout.root);
    const duplicate = typeof target === "string" ? panes.find(pane => pane.sessionId === target) : conversationPane(sessionSplitLayout, target);
    if (duplicate || (typeof target === "string" && !sessionSplitLayout.root && activeSession?.id === target)) {
      setLayoutNotice(t("split.duplicate"));
      if (duplicate) focusSplitSession(splitPaneId(duplicate));
      return;
    }
    const count = sessionSplitLayout.root === undefined ? 1 : panes.length;
    if (count >= MAXIMUM_SESSION_SPLIT_PANES) {
      setLayoutNotice(t("split.maximum"));
      return;
    }
    const next = addSessionSplit(sessionSplitLayout, target, anchorSessionId, side);
    if (next === sessionSplitLayout) return;
    commitSessionSplitLayout(next);
    if (typeof target === "string") focusSplitSession(target);
    else setFocusedSplitSessionId(splitPaneId(conversationPane(next, target)!));
  };
  const closeSessionSplitPane = (sessionId: string): void => {
    const remaining = sessionSplitPanes(sessionSplitLayout.root).filter(pane => splitPaneId(pane) !== sessionId);
    const next = removeSessionSplit(sessionSplitLayout, sessionId);
    commitSessionSplitLayout(next);
    if (focusedSplitSessionId !== sessionId && activeSession?.id !== sessionId) return;
    const replacement = remaining.find(pane => pane.sessionId === activeSession?.id) ?? remaining.find(pane => pane.sessionId !== undefined);
    setFocusedSplitSessionId(replacement?.sessionId);
    if (replacement?.sessionId) focusSplitSession(replacement.sessionId);
    else if (remaining[0]?.conversation) {
      const target = remaining[0].conversation;
      if (target.kind === "group") controller.navigate({ kind: "partners", groupId: target.id });
      else if (controller.openSourcePartner) runAction("focus-remote-partner", () => controller.openSourcePartner!(target.source, target.id, "session"));
    }
  };
  const removeSessionsFromNavigation = (
    sessions: readonly SessionView[],
    navigateAfterRemoval = true,
    { fallbackSessionIds = [], deletion }: RemovalNavigation = {}
  ): void => {
    const removed = new Set(sessions.map((session) => session.id));
    let nextLayout = sessionSplitLayout;
    for (const sessionId of removed) nextLayout = removeSessionSplit(nextLayout, sessionId);
    if (nextLayout !== sessionSplitLayout) commitSessionSplitLayout(nextLayout);
    const viewed = deletion?.viewedId ?? activeSession?.id;
    if (!navigateAfterRemoval || !viewed || !removed.has(viewed)) return;
    const live = controllerRef.current.state.snapshot.sessions;
    const replacement = sessionSplitSessionIds(nextLayout)[0] ?? fallbackSessionIds.find(sessionId =>
      !removed.has(sessionId) && live.some(session => session.id === sessionId && !session.archived));
    const redirect = deletion && sidebarDeletionRedirect(deletion.order, viewed, removed, live);
    controller.navigate(replacement ? { kind: "session", sessionId: replacement } : redirect ?? { kind: "session" });
  };
  removeCompletedSessions.current = removeSessionsFromNavigation;
  const checkArchiveSelection = (sessions: readonly SessionView[], archived: boolean): boolean => {
    // Check the whole selection before any submission, including a refreshed
    // binding received while a confirmation dialog was open.
    const live = new Map(controllerRef.current.state.snapshot.sessions.map(session => [session.id, session]));
    for (const session of sessions) {
      const reason = peerWorktreeArchiveBlocker(session, archived)
        ?? peerWorktreeArchiveBlocker(live.get(session.id) ?? session, archived);
      if (reason !== undefined) { setActionError(t(reason)); return false; }
    }
    return true;
  };
  const submitSelection = async (action: () => Promise<void>, deleting?: ReadonlySet<string>): Promise<void> => {
    const flight = { deleting, owner: connectionOwner, navigationRevision: controllerRef.current.state.navigationRevision };
    setSelectionFlight(flight);
    try { await action(); }
    finally { setSelectionFlight(current => current === flight ? undefined : current); }
  };
  const setTaskBatchArchived = async (
    review: TaskBatchRequest,
    sessions: readonly SessionView[],
    preflight?: WorktreeRemovalPreflightSummary
  ): Promise<void> => {
    const { archived, group } = review;
    if (!checkArchiveSelection(sessions, archived)) return;
    const navigationRevision = controllerRef.current.state.navigationRevision;
    const originalPaneIds = sessionSplitSessionIds(sessionSplitLayout);
    const current = () => {
      const live = controllerRef.current.state;
      return live.ready && live.connectionState === "connected" && live.activeProfile !== undefined
        && live.connectionGeneration === review.connectionGeneration
        && JSON.stringify([live.activeProfile.serverId, live.activeProfile.id]) === review.ownerId;
    };
    const completed: SessionView[] = [];
    let firstFailure: { readonly error: unknown } | undefined;
    for (const session of sessions) {
      if (!current()) return;
      try {
        const sessionRevision = review.revisions.get(session.id);
        if (sessionRevision === undefined) throw new Error(t("projects.batchChanged"));
        await controllerRef.current.archiveSession(session.id, archived, preflight?.archiveConfirmations?.[session.id], {
          scope: group.scope, sessionRevision
        });
        completed.push(session);
      } catch (error) { firstFailure ??= { error }; }
    }
    if (!current()) return;
    review.onSettled?.(new Set(completed.map(session => session.id)));
    if (archived && completed.length > 0) {
      const unchangedRoute = controllerRef.current.state.navigationRevision === navigationRevision;
      removeCompletedSessions.current?.(completed, true, { fallbackSessionIds: unchangedRoute ? originalPaneIds : [] });
    }
    const result = t(archived ? "projects.batchArchived" : "projects.batchRestored", { count: completed.length });
    if (firstFailure !== undefined) {
      throw new Error(t("projects.batchFailed", { result, count: sessions.length - completed.length,
        reason: messageOf(firstFailure.error, t("error.unexpected")) }));
    }
    setLayoutNotice(result);
  };
  const prepareWorktreeRemoval = async (
    sessions: readonly SessionView[],
    review: "archive" | "initial" | "fresh" = "fresh"
  ): Promise<WorktreeRemovalPreflightSummary | undefined> => {
    const ownerId = removalOwnerId;
    const current = (): boolean => authenticatedConnectionKey(controllerRef.current.state) === connectionOwner;
    if (ownerId === undefined || !current()) return undefined;
    const requestGeneration = ++removalRequestGenerationRef.current;
    const preflight = review === "archive" ? await summarizeSessionArchivePreflights(
      sessions.map((session) => session.id),
      controller.getSessionWorktreeRemovalPreview
    ) : await summarizeWorktreeRemovalPreflights(
      ownerId,
      sessions.map((session) => session.id),
      controller.getSessionWorktreeRemovalPreview,
      review
    );
    if (removalRequestGenerationRef.current !== requestGeneration || !current()) return undefined;
    return review === "archive" ? preflight
      : withActiveLeadWarnings(preflight, sessions, controllerRef.current.state.snapshot.sessions);
  };
  const prefetchRemoval = (session: SessionView): void => {
    const ownerId = removalOwnerId;
    if (ownerId === undefined || session.archived) return;
    prefetchWorktreeRemovalPreflight(
      ownerId,
      session.id,
      controller.getSessionWorktreeRemovalPreview
    );
  };
  const archiveSessionsNow = async (
    sessions: readonly SessionView[],
    onArchived?: () => void,
    preflight?: WorktreeRemovalPreflightSummary,
    taskBatch?: TaskBatchRequest
  ): Promise<void> => {
    if (preflight?.archiveUnavailable === true) return;
    if (taskBatch !== undefined) {
      const apply = () => setTaskBatchArchived(taskBatch, sessions, preflight);
      if (taskBatch.onSettled) await submitSelection(apply);
      else await apply();
      return;
    }
    if (!checkArchiveSelection(sessions, true)) return;
    const owner = state.activeProfile;
    if (owner === undefined) return;
    const isCurrentOwner = (): boolean => {
      const current = controllerRef.current.state;
      return current.ready && current.connectionState === "connected" && current.activeProfile !== undefined
        && current.connectionGeneration === state.connectionGeneration
        && current.activeProfile.id === owner.id && current.activeProfile.serverId === owner.serverId;
    };
    for (const session of sessions) {
      if (!isCurrentOwner()) return;
      await controllerRef.current.archiveSession(session.id, true, preflight?.archiveConfirmations?.[session.id]);
    }
    if (!isCurrentOwner()) return;
    removeCompletedSessions.current?.(sessions, onArchived === undefined);
    if (controllerRef.current.state.navigationRevision === state.navigationRevision) onArchived?.();
  };
  const requestArchiveSessions = (
    sessions: readonly SessionView[],
    onArchived?: () => void,
    taskBatch?: TaskBatchRequest
  ): void => {
    const batch = uniqueSessions(sessions).filter((session) => !session.archived);
    if (batch.length === 0 || !checkArchiveSelection(batch, true)) return;
    runAction(`archive-preflight:${batch.map((session) => session.id).join(",")}`, async () => {
      const removed = new Set(batch.map((session) => session.id));
      if (state.route.kind === "files" && activeSession !== undefined && removed.has(activeSession.id)) {
        const allowed = await requestWorkspaceDocumentLeave({
          reason: "switch-session",
          matches: (identity) => removed.has(identity.sessionId)
        });
        if (!allowed) return;
      }
      const preflight = await prepareWorktreeRemoval(batch, "archive");
      if (preflight === undefined) return;
      if (taskBatch !== undefined || preflight.dirty > 0 || preflight.unknown > 0 || (preflight.activeBoundScheduleCount ?? 0) > 0) {
        setArchiveRemoval({
          sessions: batch,
          preflight,
          ...(taskBatch === undefined ? {} : { taskBatch }),
          ...(onArchived === undefined ? {} : { onArchived })
        });
        return;
      }
      await archiveSessionsNow(batch, onArchived, preflight, taskBatch);
    });
  };
  const requestTaskBatch = (selection: TaskBatchSelection): void => {
    if (removalOwnerId === undefined) return;
    const skipped = selection.group.scope.group.case === "selection" ? "session.selectionSkipped" : "projects.batchSkipped";
    if (selection.sessions.length === 0) { setActionError(t(skipped, selection.skipped)); return; }
    const request = ++removalRequestGenerationRef.current;
    runAction("task-group-review", async () => {
      const preview = await controller.getTaskBatchPreview(selection.group.scope, selection.archived, selection.sessions.map(session => session.id));
      if (request !== removalRequestGenerationRef.current || authenticatedConnectionKey(controllerRef.current.state) !== connectionOwner) return;
      const review = reviewTaskBatch(selection, preview);
      if (review === undefined) throw new Error(t("projects.batchChanged"));
      if (review.sessions.length === 0) throw new Error(t(skipped, review.skipped));
      const taskBatch = { ...review, ownerId: removalOwnerId, connectionGeneration: state.connectionGeneration };
      if (review.archived) requestArchiveSessions(review.sessions, undefined, taskBatch);
      else if (checkArchiveSelection(review.sessions, false)) setArchiveRemoval({ sessions: review.sessions, taskBatch });
    });
  };
  const requestArchiveSession = (session: SessionView, onArchived?: () => void): void => {
    if (!session.archived) {
      requestArchiveSessions([session], onArchived);
      return;
    }
    if (checkArchiveSelection([session], false)) runAction(`unarchive:${session.id}`, () => controller.archiveSession(session.id, false));
  };
  const applySnooze = (sessionId: string, generation: bigint, choice: TaskSnoozeChoice, owner: string): void => {
    if (inboxOwner !== owner) return;
    setSnoozeRequest(undefined);
    const task = controllerRef.current.state.snapshot.sessions.find(row => row.id === sessionId && row.generation === generation);
    if (!task || !(task.inboxSnoozeAllowed || task.partnerSnoozeAllowed && !offlineInbox.offline)) return;
    if (offlineInbox.offline) {
      runAction(`snooze:${sessionId}`, () => offlineInbox.queue(task, choice));
      return;
    }
    if (authenticatedConnectionKey(controllerRef.current.state) !== owner) return;
    runAction(`snooze:${sessionId}`, () => controllerRef.current.setSessionSnooze(sessionId, choice));
  };
  const requestSessionSnooze = (session: SessionView): void => {
    if (!inboxOwner || !offlineInbox.offline && authenticatedConnectionKey(controllerRef.current.state) !== inboxOwner) return;
    const current = controllerRef.current.state.snapshot.sessions.find(task => task.id === session.id);
    if (!current || current.generation !== session.generation || current.targetId !== session.targetId
      || !(current.inboxSnoozeAllowed || current.partnerSnoozeAllowed && !offlineInbox.offline)) return;
    if (taskSnoozeDeadline(offlineInbox.project(current).snooze) > Date.now()) applySnooze(current.id, current.generation, "wake", inboxOwner);
    else setSnoozeRequest({ owner: inboxOwner, sessionId: current.id, generation: current.generation });
  };
  requestSessionSnoozeRef.current = requestSessionSnooze;
  const snoozeSession = snoozeRequest?.owner === inboxOwner
    && state.snapshot.sessions.find(task => task.id === snoozeRequest?.sessionId && task.generation === snoozeRequest?.generation
      && (task.inboxSnoozeAllowed || task.partnerSnoozeAllowed && !offlineInbox.offline));
  const completeInboxTask = (session: SessionView, subscribed: boolean, observedAt: number): void => {
    if (session.completionBlocked) return;
    if (offlineInbox.offline) {
      if (!session.archived) runAction(`inbox-complete:${session.id}`, () => offlineInbox.queue(session, session.inboxCompletion?.showCompleted ? "reopen" : "complete"));
      return;
    }
    if (!inboxOwner || authenticatedConnectionKey(controllerRef.current.state) !== inboxOwner) return;
    if (session.archived || !session.pinned && !subscribed && !session.inboxCompletion?.keepOpen) { requestArchiveSession(session); return; }
    runAction(`inbox-read:${session.id}`, () => session.inboxCompletion
      ? controller.completeRetainedInboxTask(session.id, session.generation, observedAt, session.inboxCompletion)
      : controller.completeRetainedInboxTask(session.id, session.generation, observedAt));
  };
  const requestDeleteSessions = (sessions: readonly SessionView[], onSettled?: SessionDeleteDialogRequest["onSettled"]): void => {
    const batch = uniqueSessions(sessions);
    if (!batch.length || !connectionOwner || onSettled && selectionFlight) return;
    runAction(`delete-preflight:${batch.map(session => session.id).join(",")}`, async () => {
      const preflight = await prepareWorktreeRemoval(batch, "initial");
      if (preflight !== undefined) setDeleteRemoval({ sessions: batch, preflight, owner: connectionOwner, onSettled });
    });
  };
  const dismissDeleteSessions = (): void => {
    removalRequestGenerationRef.current += 1;
    setDeleteRemoval(undefined);
  };
  const confirmDeleteSessions = (deleteNative: boolean): void => {
    const request = deleteRemoval;
    if (!request || request.owner !== connectionOwner) return;
    const { sessions, onSettled } = request;
    const current = () => authenticatedConnectionKey(controllerRef.current.state) === request.owner;
    runAction(`delete-confirm:${sessions.map(session => session.id).join(",")}`, async () => {
      const refreshed = await prepareWorktreeRemoval(sessions);
      if (!refreshed || !current()) return;
      if (!sameWorktreeRemovalSummary(request.preflight, refreshed)) {
        setDeleteRemoval({ ...request, preflight: refreshed });
        return;
      }
      dismissDeleteSessions();
      const remove = (session: SessionView) => {
        const live = controllerRef.current.state.snapshot.sessions.find(row => row.id === session.id);
        if (live && live.generation !== session.generation) throw new Error(t("session.deleteChanged"));
        return controllerRef.current.deleteSession(session.id, deleteNative);
      };
      const selected = new Set(sessions.map(session => session.id));
      const apply = async () => {
        const navigationRevision = controllerRef.current.state.navigationRevision;
        if (state.route.kind === "files" && activeSession && selected.has(activeSession.id)) {
          const allowed = await requestWorkspaceDocumentLeave({
            reason: "switch-session", matches: identity => selected.has(identity.sessionId)
          });
          if (!allowed || !current()) return;
        }
        const deletion = { order: visibleSidebarSessionIds(document.querySelector<HTMLElement>(".sidebar")), viewedId: activeSession?.id };
        const finish = (completed: readonly SessionView[]) => {
          if (current() && completed.length) removeCompletedSessions.current?.(completed,
            controllerRef.current.state.navigationRevision === navigationRevision, { deletion });
        };
        if (!onSettled) {
          await remove(sessions[0]!);
          finish(sessions);
          return;
        }
        const result = await deleteSelectedTasks(sessions, current, remove);
        if (!result || !current()) return;
        const { completed, unconfirmed, failures } = result;
        onSettled(new Set([...completed, ...unconfirmed].map(session => session.id)));
        finish(completed);
        let notice = t("session.batchDeleted", { count: completed.length });
        if (unconfirmed.length) notice += t("session.deleteUnconfirmed", { count: unconfirmed.length });
        if (failures.length) throw new Error(t("projects.batchFailed", { result: notice, count: failures.length,
          reason: messageOf(failures[0]!.reason, t("error.unexpected")) }));
        if (unconfirmed.length) throw new Error(notice);
        setLayoutNotice(notice);
      };
      await submitSelection(apply, selected);
    });
  };
  const copyTaskLink = (session: Pick<SessionView, "id">, targetProfileId = state.activeProfile?.id, commandFocus?: TaskCommandFocus): void => {
    const request = ++taskLinkCopyRef.current;
    const report = (copied: boolean): void => {
      const current = controllerRef.current.state;
      if (request !== taskLinkCopyRef.current || (commandFocus && (authenticatedConnectionKey(current) !== connectionOwner
        || current.navigationRevision !== state.navigationRevision || !focusedCommandTask(current, commandFocus)))) return;
      setLayoutNotice(t(copied ? "session.taskLinkCopied" : "session.taskLinkCopyFailed"));
    };
    try {
      const native = window.jokoDesktop?.capabilities?.includes("navigation.deepLinks") === true;
      // Only the existing Web button may use a browser URL, never a Desktop command.
      if ((commandFocus || window.jokoDesktop) && !native) return report(false);
      let link: string;
      if (native) {
        const owners = state.profiles.filter(profile => profile.id === targetProfileId);
        const source = owners.length === 1 ? owners[0] : undefined;
        const live = controllerRef.current.state.profiles.filter(profile => profile.id === targetProfileId);
        if (!source?.serverId || live.length !== 1 || live[0]!.serverId !== source.serverId
          || live[0]!.deviceId !== source.deviceId) return report(false);
        link = buildPublicTaskLink({ sessionId: session.id, serverId: source.serverId });
      } else link = sessionTaskLink(window.location, session.id, targetProfileId);
      const clipboard = navigator.clipboard;
      if (typeof clipboard?.writeText !== "function") return report(false);
      void clipboard.writeText(link).then(() => report(true), () => report(false));
    } catch {
      report(false);
    }
  };
  const copyTargetLink = async (target: TargetView): Promise<void> => {
    const current = () => connectionOwner !== undefined && authenticatedConnectionKey(controllerRef.current.state) === connectionOwner;
    const project = { projectId: target.id, serverId: state.activeProfile?.serverId ?? "" };
    try {
      if (!current() || visibleLinkedProject(controllerRef.current.state, project)?.backendId !== target.backendId) {
        throw new Error("Project unavailable.");
      }
      const link = projectLinkForClipboard(window.location, project, window.jokoDesktop);
      await navigator.clipboard.writeText(link);
      if (current()) setLayoutNotice(t("projects.linkCopied"));
    } catch {
      if (current()) setLayoutNotice(t("projects.linkCopyFailed"));
    }
  };
  const openTaskWindow = (
    session: Pick<SessionView, "id">,
    options?: {
      readonly profileId?: string;
      readonly messageEventId?: string;
      readonly messageId?: string;
    }
  ): void => {
    const desktop = window.jokoDesktop;
    const profileId = options?.profileId ?? state.activeProfile?.id;
    const anchor: SessionWindowMessageAnchor | undefined = options?.messageEventId !== undefined || options?.messageId !== undefined
      ? {
          ...(options.messageEventId === undefined ? {} : { messageEventId: options.messageEventId }),
          ...(options.messageId === undefined ? {} : { messageId: options.messageId })
        }
      : undefined;
    if (desktop?.capabilities.includes("session.windows") === true && profileId !== undefined) {
      void desktop.sessionWindows.open({
        profileId,
        sessionId: session.id,
        ...(anchor?.messageEventId === undefined ? {} : { messageEventId: anchor.messageEventId }),
        ...(anchor?.messageId === undefined ? {} : { messageId: anchor.messageId })
      }).catch(() => setLayoutNotice(t("split.openFailed")));
      return;
    }
    try {
      if (openSessionWindowFallback(window.location, session.id, profileId, anchor) === null) setLayoutNotice(t("split.openFailed"));
    } catch {
      setLayoutNotice(t("split.openFailed"));
    }
  };
  const executeMoveTaskToProject = (
    authoritative: SessionView,
    placement: SessionProjectNavigationPlacement,
    destinationName?: string,
    fromPending?: PendingRunningTaskMove
  ): void => {
    const clearPending = (): void => {
      if (fromPending === undefined) return;
      setPendingRunningMoves((current) => {
        if (!current.has(authoritative.id)) return current;
        const next = new Map(current);
        next.delete(authoritative.id);
        return next;
      });
    };
    if (sameSessionProjectPlacement(authoritative, placement)) {
      clearPending();
      return;
    }
    if (movingSessionProjectIdsRef.current.has(authoritative.id)) return;
    const resolvedDestination = placement.kind === "project"
      ? state.snapshot.targets.find((target) => target.id === placement.projectId && !target.archived && target.remoteWorkspace === undefined)
      : undefined;
    if (placement.kind === "project" && resolvedDestination === undefined) {
      clearPending();
      setLayoutNotice(t("session.moveProjectUnavailable"));
      return;
    }
    const ownerLayout = sidebarOwnerLayoutFor(state.preferences.sidebarOwnerLayouts, placementOwnerId);
    const destinationWasCollapsed = placement.kind === "project"
      ? ownerLayout.collapsedProjectIds.includes(placement.projectId) : ownerLayout.collapsedDialogue;
    const setDestinationCollapsed = (collapsed: boolean) => controller.setSidebarOwnerLayout(
      layout => sessionProjectDestinationCollapsePatch(layout, placement, collapsed)
    );
    setActionError(undefined);
    setLayoutNotice(undefined);
    setSessionProjectOverrides((current) => new Map(current).set(authoritative.id, placement));
    const nextMoving = new Set(movingSessionProjectIdsRef.current);
    nextMoving.add(authoritative.id);
    movingSessionProjectIdsRef.current = nextMoving;
    setMovingSessionProjectIds(nextMoving);
    if (destinationWasCollapsed) void setDestinationCollapsed(false).catch(() => undefined);
    void controller.moveSessionProject(
      authoritative.id,
      placement.kind === "project" ? placement.projectId : undefined
    ).then(() => {
      clearPending();
      setLayoutNotice(placement.kind === "project"
        ? t("session.moveProjectSuccess", { project: destinationName ?? resolvedDestination!.name })
        : t("session.moveDialogueSuccess"));
    }).catch((error: unknown) => {
      setSessionProjectOverrides((current) => {
        return rollbackSessionProjectOverride(current, authoritative.id, placement);
      });
      if (destinationWasCollapsed) void setDestinationCollapsed(true).catch(() => undefined);
      if (fromPending !== undefined && fromPending.owner === placementOwnerIdRef.current) {
        const retryPending = nextRunningTaskMoveRetry(fromPending, sessionsSnapshotRef.current);
        if (retryPending !== undefined) {
          setPendingRunningMoves((current) => current.has(authoritative.id) ? new Map(current).set(authoritative.id, retryPending) : current);
          return;
        }
      }
      clearPending();
      setLayoutNotice(t("session.moveProjectFailed"));
      setActionError(messageOf(error, t("error.unexpected")));
    }).finally(() => {
      const next = new Set(movingSessionProjectIdsRef.current);
      next.delete(authoritative.id);
      movingSessionProjectIdsRef.current = next;
      setMovingSessionProjectIds(next);
    });
  };
  executeMoveTaskToProjectRef.current = executeMoveTaskToProject;
  const moveTaskToProject = (session: SessionView, placement: SessionProjectNavigationPlacement): void => {
    const authoritative = state.snapshot.sessions.find((candidate) => candidate.id === session.id);
    if (authoritative === undefined) {
      setLayoutNotice(t("session.moveProjectUnavailable"));
      return;
    }
    if (sameSessionProjectPlacement(authoritative, placement) || movingSessionProjectIdsRef.current.has(session.id)) return;
    const destination = placement.kind === "project"
      ? state.snapshot.targets.find((target) => target.id === placement.projectId && !target.archived && target.remoteWorkspace === undefined)
      : undefined;
    if (placement.kind === "project" && destination === undefined) {
      setLayoutNotice(t("session.moveProjectUnavailable"));
      return;
    }
    const destinationName = placement.kind === "project" ? destination!.name : t("newTask.dialogue");
    const block = sessionProjectMoveBlock(authoritative);
    if (block !== undefined && block !== "busy") {
      setLayoutNotice(t(block === "archived"
        ? "session.moveProjectBlockedArchived"
        : block === "remote"
          ? "session.moveProjectBlockedRemote"
          : block === "attached"
            ? "session.moveProjectBlockedAttached"
            : "session.moveProjectBlockedClosed"));
      return;
    }
    const requestSeq = ++runningMoveRequestSeqRef.current;
    const owner = placementOwnerId;
    if (block === "busy") {
      setRunningMoveDialog({ owner, session: authoritative, placement, destinationName, teamSessionIds: [] });
      void discoverActiveCollaborationWorkerSessionIds(authoritative.id, controller).then((teamSessionIds) => {
        if (runningMoveRequestSeqRef.current !== requestSeq || teamSessionIds.length === 0) return;
        setRunningMoveDialog((current) => current?.session.id === authoritative.id ? { ...current, teamSessionIds } : current);
      });
      return;
    }
    void discoverActiveCollaborationWorkerSessionIds(authoritative.id, controller).then((teamSessionIds) => {
      if (placementOwnerIdRef.current !== owner || runningMoveRequestSeqRef.current !== requestSeq) return;
      const latest = state.snapshot.sessions.find((candidate) => candidate.id === authoritative.id);
      if (latest === undefined) return;
      if (busyTeamSessionsForMove(latest, teamSessionIds, state.snapshot.sessions).length > 0) {
        setRunningMoveDialog({ owner, session: latest, placement, destinationName, teamSessionIds });
        return;
      }
      executeMoveTaskToProject(latest, placement, destinationName);
    });
  };
  const confirmRunningTaskMove = (mode: RunningTaskMoveMode): void => {
    const request = runningMoveDialog;
    setRunningMoveDialog(undefined);
    if (request === undefined || request.owner !== placementOwnerId) return;
    const latest = state.snapshot.sessions.find((candidate) => candidate.id === request.session.id);
    if (latest === undefined) return;
    const busyMembers = busyTeamSessionsForMove(latest, request.teamSessionIds, state.snapshot.sessions);
    if (busyMembers.length === 0) {
      executeMoveTaskToProject(latest, request.placement, request.destinationName);
      return;
    }
    const pending: PendingRunningTaskMove = {
      owner: request.owner,
      sessionId: latest.id,
      sessionName: latest.name,
      placement: request.placement,
      destinationName: request.destinationName,
      mode,
      teamSessionIds: request.teamSessionIds
    };
    setPendingRunningMoves((current) => new Map(current).set(latest.id, pending));
    if (mode === "stopNow") {
      for (const member of busyMembers) {
        void controller.pauseQueue(member.id, "moving task").catch(() => undefined);
        if (member.activeRunId !== undefined) {
          void controller.abort(member.activeRunId).catch(() => undefined);
        }
      }
    }
  };
  const splitTitles = new Map(conversationNames);
  for (const { key, conversation } of sessionSplitPanes(sessionSplitLayout.root)) {
    if (conversation?.kind !== "remote") continue;
    const source = state.partnerSources?.find(item => item.key === conversation.source);
    const live = source && state.remoteMachineSnapshots?.[source.profileId];
    const partner = source && live && partnerSourceKey(live.profile) === source.key
      && (source.status === "online" || source.status === "loading") && source.rows.find(row => row.id === conversation.id);
    splitTitles.set(key, partner ? partner.displayName + " · " + source.name : t("workbench.sourceUnavailable"));
  }
  const renderSessionSplitPane = (sessionId: string): JSX.Element | null => {
    if (activeSession?.id === sessionId) return renderActiveSessionPane(false);
    const pane = sessionSplitPanes(sessionSplitLayout.root).find(item => splitPaneId(item) === sessionId);
    const owned = splitOwnerId !== undefined && splitOwnerRef.current === splitOwnerId;
    if (pane?.conversation) {
      const { source, id } = pane.conversation;
      if (!owned || !connectionOwner || !state.activeProfile) return null;
      if (pane.conversation.kind === "remote") {
        return <RemotePartnerPane key={JSON.stringify([connectionOwner, pane.key])} home={controller} t={t}
          target={pane.conversation} workerReceipts={workerReceipts} runAction={runAction}
          onCopyTaskLink={copyTaskLink} onOpenSessionWindow={(session, profileId) => openTaskWindow(session, { profileId })}
          onOpenNavigation={() => setWindowNavigationOpen(true)} />;
      }
      if (partnerSourceKey(state.activeProfile) !== source) return null;
      const key = JSON.stringify([connectionOwner, pane.key]);
      const props = { controller, t,
        onOpenNavigation: () => setWindowNavigationOpen(true),
        onPaneTitle: (name: string) => setConversationTitle(pane.key, name) };
      return id.startsWith("network:")
        ? <PartnerNetworkPage key={key} {...props} route={id} />
        : <PartnerGroupPage key={key} {...props} groupId={id} />;
    }
    const paneKey = owned ? pane?.key : undefined;
    const session = state.snapshot.sessions.find(candidate => candidate.id === sessionId);
    return <SplitSessionPaneHost
      key={workerPaneOwner(connectionOwner, session) ?? sessionId}
      foregroundVisible={documentForeground && visibleTaskPaneSessionIds.includes(sessionId)}
      workerReceipts={workerReceipts}
      controller={controller}
      sessionId={sessionId}
      allowSplitMessageDelete={paneKey !== undefined}
      onSplitMessageForkOpened={paneKey === undefined ? undefined : (completion) => {
        setSplitMessageForks((current) => [...current, { ...completion, paneKey, sourceSessionId: sessionId }]);
      }}
      navigationOpen={navigationOpen}
      t={t}
      runAction={runAction}
      onOpenNavigation={() => setWindowNavigationOpen(true)}
      onRename={requestRename}
      onManageTaskTags={(session) => setTaskTagSessionId(session.id)}
      onPin={(session) => runAction(`pin:${session.id}`, () => controller.pinSession(session.id, !session.pinned))}
      onArchive={requestArchiveSession}
      onPrefetchRemoval={prefetchRemoval}
      onDelete={(session) => requestDeleteSessions([session])}
      onMoveSessionProject={moveTaskToProject}
      onCopyToAnotherNode={controller.taskCopy ? (session) => {
        if (taskCopySourceSupported(session, state.snapshot)) {
          setTaskCopyRequest({ owner: controller.taskCopy!.owner, session });
        }
      } : undefined}
      onOpenProjectSettings={(projectId) => controller.navigate({ kind: "projects", projectId })}
      movingSessionProject={movingSessionProjectIds.has(sessionId)}
      onCopyTaskLink={copyTaskLink}
      onExportPortableSession={setPortableExportSession}
      onSplitSession={(session, side) => addSessionToSplit(session.id, session.id, side)}
      onOpenSessionWindow={openTaskWindow}
      onOpenTurnReview={(session, changeSetId, selectedPath) => {
        focusSplitSession(session.id);
        setInspectorTurnReviewFocusRequest(createInspectorTurnReviewRequest(
          ++inspectorTurnReviewFocusRequestIdRef.current,
          session.id,
          changeSetId,
          selectedPath
        ));
        void controller.setInspectorOpen(true);
      }}
    />;
  };

  return (
    <DesktopPageSearchTextAccess.Provider value={desktopPageSearchOpen}>
    <PartnerConversationScope controller={controller} session={activeSession} active={state.route.kind === "session"} t={t}
      onOpenTopic={(topicSessionId) => addSessionToSplit(topicSessionId, activeSession?.id ?? topicSessionId, "right")}>
    <PartnerAvatarProvider controller={controller} ownerKey={state.connectionState === "connected" && state.activeProfile
      ? JSON.stringify([state.activeProfile.id, state.activeProfile.deviceId, state.activeProfile.serverId, state.activeProfile.origin, state.snapshot.generation.toString()]) : undefined}>
    <ProjectLinkContext.Provider value={commandOwner ? { state, locate: projectLocation.locate } : undefined}>
    <TaskActivityProvider controller={controller} t={t}>
    <div
      ref={appShellRef}
      className={cx("app", shellNavigationOpen && "has-navigation", settingsRoute ? "navigation-hidden" : `navigation-${navigationMode}`, formalFilesMode && "workspace-files-mode", navigationDrag !== undefined && !settingsRoute && "is-navigation-resizing", inspectorAttached && !visibility.hidden.has("tools") && "has-inspector")}
      data-wallpaper-active={wallpaperActive ? "true" : undefined}
      data-wallpaper-video={wallpaperVideo ? "true" : undefined}
      data-wallpaper-preset={selectedWallpaper?.preset}
      data-wallpaper-motion={hasPresetMotion(selectedWallpaper?.preset) && wallpaper?.motion === "dynamic" ? "dynamic" : undefined}
      data-task-visit-history={desktopTaskHistory ? "true" : undefined}
      style={{
        ...(wallpaperActive ? {
          "--app-wallpaper-image": selectedWallpaper.preset ? presetBackground(selectedWallpaper.preset)
            : !wallpaperVideo ? `url("${selectedWallpaper.url}")`
              : wallpaper.plugin?.posterId && !wallpaper.playlist?.current
                ? `url("joko-wallpaper://image/${wallpaper.plugin.posterId}.webp")` : "none",
          ...wallpaperStyle(wallpaper)
        } : {}),
        "--sidebar-width": `${navigationWidth}px`,
        "--sidebar-expanded-width": `${state.preferences.navigationWidth}px`
      } as CSSProperties}
    >
      {wallpaperVideo && <WallpaperVideo key={wallpaperVideo.id} url={wallpaperVideo.url} dynamic={wallpaper?.motion === "dynamic"} />}
      {window.jokoDesktop?.capabilities.includes("native.taskStatus") === true && <NativeTaskStatusBridge
        controller={controller}
        ownsProjection={!auxiliaryApplicationWindow}
        visibleSessionIds={visibleTaskPaneSessionIds}
      />}
      <DesktopRemoteDesktopStatus t={t} />
      {desktopTaskHistory && <div className="desktop-task-visit-controls">
        <IconButton label={t("settings.shortcuts.items.session-history-back.label")} disabled={previousVisit === undefined}
          onClick={() => { visitTask(previousVisit); }}><ArrowLeft aria-hidden="true" /></IconButton>
        <IconButton label={t("settings.shortcuts.items.session-history-forward.label")} disabled={nextVisit === undefined}
          onClick={() => { visitTask(nextVisit); }}><ArrowRight aria-hidden="true" /></IconButton>
      </div>}
      {visibility.hidden.size > 0 && <button className="plugin-visibility-reset" type="button"
        onClick={visibility.reset}>{t("extensions.hostUi.restore")}</button>}
      <TaskActivityBanner />
      <a className="skip-link" href="#main-content">{t("app.skipToContent")}</a>
      <DesktopPageSearchBar overrides={shortcutOverrides} t={t} onOpenChange={setDesktopPageSearchOpen} />
      {commandOwner !== undefined && <GlobalCommandPalette
        key={commandKey}
        actions={windowCommands} overrides={shortcutOverrides} t={t} extensionCommands={extensionViewCommands.available}
        onFocusCapture={extensionViewCommands.capture} />}
      {extensionViewCommands.modal}
      {(formalFilesMode || settingsRoute) && renderTaskPalette((_profile, snapshot) => snapshot.sessions)}
      {!auxiliaryApplicationWindow && <ShortcutHelpDialog key={connectionOwner} overrides={shortcutOverrides} t={t} onCustomize={() => {
        const source = window.location.hash;
        runAction("shortcut-help:settings", async () => {
          if (await navigateFromApplicationMenu({ kind: "settings" }, () => window.location.hash === source)) {
            window.location.hash = "#/settings/shortcuts";
          }
        });
      }} />}
      {applicationMenuFeedback}
      {!formalFilesMode && !settingsRoute && <Sidebar
        projectNavigationRef={projectLocation.sidebar}
        renderTaskPalette={renderTaskPalette}
        partnerController={commandOwner === undefined ? undefined : controller}
        appShortcutOverrides={shortcutOverrides}
        groupNavigation={partners => <><PartnerGroupsNavigation controller={controller} t={t} onClose={closeNavigation}>
          <PartnerNetworkNavigation controller={controller} onClose={closeNavigation}>
            {connectionOwner && sessionSplitLayout.root && <SplitGroupTitles onTitle={setConversationTitle}
              groups={sessionSplitPanes(sessionSplitLayout.root).flatMap(pane => pane.conversation?.kind === "group" && state.activeProfile
                && pane.conversation.source === partnerSourceKey(state.activeProfile)
                ? [{ key: pane.key, route: pane.conversation.id, title: conversationNames.get(pane.key) }] : [])} />}
            {partners}
          </PartnerNetworkNavigation>
        </PartnerGroupsNavigation><TaskSharingNavigation controller={controller} t={t} onClose={closeNavigation} /></>}
        snapshot={sidebarReadSnapshot}
        pairedDraftSessionIds={state.pairedDraftSessionIds}
        activeSessionId={creatingNewSession ? undefined : activeSession?.id}
        viewedAttentionSessionId={viewedAttentionKey ? activeSession?.id : undefined}
        route={state.route}
        locale={state.effectiveLocale}
        messageSearchSort={state.preferences.messageSearchSort}
        sidebarOwnerId={state.activeProfile.serverId}
        sidebarDisplayPreferences={state.preferences.sidebarDisplayPreferences}
        sidebarOwnerLayouts={state.preferences.sidebarOwnerLayouts}
        open={navigationOpen}
        mode={navigationMode}
        width={navigationWidth}
        searchInputRef={searchInputRef}
        t={t}
        probeRuntimeActivity={controller.probeRuntimeActivity}
        machineControl={{
          ...(!auxiliaryApplicationWindow && window.jokoDesktop?.remoteDesktopViewer !== undefined ? {
            remoteDesktops: state.snapshot.devices.filter((device) => device.kind === "desktop" && !device.revoked && device.id !== state.activeProfile?.deviceId)
              .map((device) => ({ deviceId: device.id, name: device.name, enabled: device.presence === "online" && device.remoteControlEnabled &&
                state.snapshot.deviceControlRelations.some((relation) => relation.controllerDeviceId === state.activeProfile?.deviceId && relation.targetDeviceId === device.id && relation.effective) })),
            onRemoteDesktop: (deviceId: string) => {
              const peer = state.snapshot.devices.find((device) => device.id === deviceId);
              if (peer !== undefined) runAction(`remote-desktop:${deviceId}`, () => openDesktopRemoteDesktopViewer(controller,
                desktopRemoteDesktopViewerOwner(state), { deviceId, name: peer.name }));
            }
          } : {}),
          profiles: state.profiles,
          activeProfile: state.activeProfile,
          presenceByProfile: state.machinePresenceByProfile,
          caches: state.machineCaches,
          liveProjectSources: state.nativeTaskStatusLiveSources,
          selection: state.preferences.machineSelection,
          onSelectionChange: (selection) => { void controller.setMachineSelection(selection); },
          onRefresh: () => runAction("refresh-machines", () => controller.refreshMachines()),
          onSwitch: (profile) => {
            if (profile.id !== state.activeProfile?.id) runAction(`switch-machine:${profile.id}`, () => controller.switchMachine(profile.id));
          },
          onRepair: () => controller.navigate({ kind: "settings" }),
          onOpenCachedSession: (profileId, sessionId, openAtLatest) => runAction(
            `open-machine-session:${profileId}:${sessionId}`,
            () => openAtLatest ? controller.openMachineSession(profileId, sessionId, { openAtLatest })
              : controller.openMachineSession(profileId, sessionId)
          ),
          onOpenMessageMatch: (profileId, match) => {
            messageJumpGenerationRef.current += 1;
            setTimelineFocusRequest(undefined);
            setSearchTimelineWindow(undefined);
            runAction(`open-machine-message:${profileId}:${match.sessionId}:${match.eventId}`, () =>
              controller.openMachineSession(profileId, match.sessionId, {
                messageEventId: match.eventId,
                messageId: match.timelineItemId
              })
            );
          },
          ...(controller.readRemoteSession === undefined ? {} : {
            onReadSession: (profileId: string, sessionId: string, signal?: AbortSignal) =>
              controller.readRemoteSession!(profileId, sessionId, signal)
          }),
          ...(controller.renameRemoteSession === undefined ? {} : {
            onRenameSession: async (profileId: string, sessionId: string, name: string) => {
              await controller.renameRemoteSession!(profileId, sessionId, name);
            }
          }),
          onMarkSessionUnread: controller.markRemoteSessionUnread,
          ...(controller.pinRemoteSession === undefined ? {} : {
            onPinSession: async (profileId: string, sessionId: string, pinned: boolean) => {
              await controller.pinRemoteSession!(profileId, sessionId, pinned);
            }
          }),
          ...(controller.archiveRemoteSession === undefined ? {} : {
            onArchiveSession: async (profileId: string, sessionId: string, archived: boolean) => {
              await controller.archiveRemoteSession!(profileId, sessionId, archived);
            }
          }),
          ...(controller.applyRemoteInboxChoice === undefined && controller.remoteInboxOperation === undefined ? {} : {
            onInboxChoice: (profile: ConnectionProfile, source: InboxTaskSource, choice: RemoteInboxChoice) =>
              runAction(`remote-inbox:${profile.id}:${source.session.id}`, async () => {
                const current = controllerRef.current;
                if (current.state.machinePresenceByProfile?.[profile.id] === "online") {
                  await current.applyRemoteInboxChoice?.(profile, source, choice);
                } else if (choice !== "unarchive") await pairedInbox.queue(profile, source, choice);
              })
          }),
          ...(controller.remoteInboxOperation === undefined ? {} : {
            inboxEntries: pairedInbox.entries,
            onCancelInboxChoice: (profile: ConnectionProfile, id: string) =>
              runAction(`remote-inbox-cancel:${id}`, () => pairedInbox.cancel(profile, id))
          }),
          ...(controller.deleteRemoteSession === undefined ? {} : {
            onDeleteSession: async (profileId: string, sessionId: string, deleteNative?: boolean) => {
              await controller.deleteRemoteSession!(profileId, sessionId, deleteNative);
            }
          })
        }}
        onNotice={setLayoutNotice}
        onNavigate={(route) => {
          if (heldUnread && route.kind === "session" && route.sessionId === activeSession?.id) {
            setReadingEntry({ view: readingView, mark: manualMark });
          }
          if (route.kind === "extensionMainView") { openInspectorExtension(route.extensionId, undefined, inspectorLayoutOwner(state.activeProfile)); return; }
          messageJumpGenerationRef.current += 1;
          setTimelineFocusRequest(undefined);
          setSearchTimelineWindow(undefined);
          controller.navigate(route);
        }}
        onNewTask={() => controller.navigate({ kind: "newSession" })}
        onNewTaskInTarget={(target) => controller.navigate({ kind: "newSession", targetId: target.id })}
        onNewDialogue={(backendId) => controller.navigate({ kind: "newSession", dialogueBackendId: backendId })}
        onRename={(session, name) => runAction(`rename:${session.id}`, () => controller.renameSession(session.id, name))}
        onSuggestTitle={(session, signal) => controller.suggestSessionTitle(session.id, signal)}
        titleSuggestionOwnerKey={connectionOwner}
        onToggleTaskTag={(session, tagId, attached) => runAction(
          `task-tag:${session.id}:${tagId}:${attached ? "attach" : "detach"}`,
          () => controller.setSessionTaskTags(session.id, [session.id], [tagId], attached)
        )}
        onManageTaskTags={(session) => setTaskTagSessionId(session.id)}
        onPin={(session) => runAction(`pin:${session.id}`, () => controller.pinSession(session.id, !session.pinned))}
        onPinTarget={(target) => runAction(`project-pin:${target.id}`, () => controller.updateTarget(target.id, { pinned: !target.pinned }, target.revision))}
        onRenameTarget={(target, name) => runAction(`project-rename:${target.id}`, () => controller.updateTarget(target.id, { name }, target.revision))}
        projectArtwork={projectArtworkSource(controller)}
        getProjectArchivePreview={controller.archiveProjectKeepingFiles === undefined ? undefined : controller.getProjectArchivePreview}
        onRemoveTarget={(target, archive) => runAction(`project-archive:${target.id}`, async () => {
          if (archive === undefined) await controller.archiveTarget(target.id, true);
          else {
            if (controller.archiveProjectKeepingFiles === undefined) throw new Error(t("projects.archiveRemovalReviewFailed"));
            await controller.archiveProjectKeepingFiles(target.id, archive);
          }
        })}
        onTaskBatch={requestTaskBatch}
        onCopyTargetLink={copyTargetLink}
        onArchive={requestArchiveSession}
        onMarkUnread={state.connectionState === "connected" && controller.markSessionUnread && !state.sessionAccess
          ? session => runAction(`unread:${session.id}`, () => controller.markSessionUnread!(session)) : undefined}
        onSnooze={requestSessionSnooze}
        {...(offlineInbox.offline ? { projectedInboxSessions: state.snapshot.sessions.map(offlineInbox.project), inboxOffline: {
          entries: offlineInbox.entries, cancel: (id: string) => runAction(`inbox-cancel:${id}`, () => offlineInbox.cancel(id))
        } } : {})}
        {...(inboxOwner === undefined ? {} : { onCompleteInboxTask: completeInboxTask })}
        onPrefetchRemoval={prefetchRemoval}
        onDelete={(session) => requestDeleteSessions([session])}
        selectionPending={selectionFlight !== undefined}
        onBulkDelete={requestDeleteSessions}
        onCopyTaskLink={copyTaskLink}
        onExportPortableSession={setPortableExportSession}
        onSplitSession={(session, side) => {
          const anchor = focusedSplitSessionId ?? activeSession?.id;
          if (anchor !== undefined) addSessionToSplit(session.id, anchor, side);
        }}
        onOpenSessionWindow={openTaskWindow}
        movingSessionProjectIds={movingSessionProjectIds}
        onMoveSessionProject={moveTaskToProject}
        onCopyToAnotherNode={controller.taskCopy ? (session) => {
          if (taskCopySourceSupported(session, state.snapshot)) {
            setTaskCopyRequest({ owner: controller.taskCopy!.owner, session });
          }
        } : undefined}
        onOpenProjectSettings={(projectId) => controller.navigate({ kind: "projects", projectId })}
        onSearchMessages={(query, semanticMode, filters, signal) => collectNavigationMessageMatches(controller, query, { scope: { kind: "owner" }, filters, pageSize: 100, semanticMode, signal })}
        onSearchRemoteMessages={(query, semanticMode, filters, signal, projects) => controller.searchRemoteSessionMessages(query, {
          scope: { kind: "owner" }, filters, pageSize: 100, semanticMode, signal, ...(projects === undefined ? {} : { projects })
        })}
        onMessageSearchSortChange={(sort) => { void controller.setMessageSearchSort(sort); }}
        onSidebarDisplayPreferencesChange={(patch) => { void controller.setSidebarDisplayPreferences(patch); }}
        onSidebarOwnerLayoutChange={(patch) => { void controller.setSidebarOwnerLayout(patch); }}
        onRunSchedule={(schedule) => runSidebarScheduleAction(() => controller.runSchedule(schedule.id))}
        onToggleSchedule={(schedule) => runSidebarScheduleAction(() => controller.setScheduleEnabled(schedule.id, !schedule.enabled))}
        onPreviewScheduleDeletion={(schedule) => prepareScheduleDeletion(controller, schedule, state.snapshot.sessions, prepareWorktreeRemoval)}
        onDeleteSchedule={(schedule, disposition) => runSidebarScheduleAction(async () => {
          const result = await deleteScheduleWithGeneratedSessions(
            controller,
            schedule,
            disposition,
            state.snapshot.sessions
          );
          const completed = state.snapshot.sessions.filter((session) => result.completedSessionIds.includes(session.id));
          if (completed.length > 0) removeSessionsFromNavigation(completed);
          if (result.failures.length > 0) {
            setActionError(t(
              disposition === "archive" ? "scheduler.deletePartialArchive" : "scheduler.deletePartialDelete",
              { failed: result.failures.length, total: result.generatedSessionIds.length }
            ));
          }
        })}
        onOpenMessageMatch={(match: SessionMessageSearchMatchView) => {
          messageJumpGenerationRef.current += 1;
          setTimelineFocusRequest(undefined);
          setSearchTimelineWindow(undefined);
          controller.navigate({
            kind: "session",
            sessionId: match.sessionId,
            messageEventId: match.eventId,
            messageId: match.timelineItemId
          });
          closeNavigation();
        }}
        onClose={closeNavigation}
        onHide={() => setNavigationMode("hidden")}
        onCollapse={() => setNavigationMode("rail")}
        onExpand={() => setNavigationMode("expanded")}
        onResizePointerDown={beginNavigationResize}
        onResizePointerMove={moveNavigationResize}
        onResizePointerUp={(event) => finishNavigationResize(event)}
        onResizePointerCancel={(event) => finishNavigationResize(event, true)}
        onResizeKeyDown={handleNavigationResizeKey}
        onResetWidth={() => setWindowNavigationLayout({ mode: "expanded", width: NAVIGATION_DEFAULT_WIDTH })}
        onDisconnect={() => void controller.disconnect()}
      />}
      {shellNavigationOpen && <button className="panel-scrim panel-scrim--navigation" type="button" aria-label={t("a11y.closeNavigation")} onClick={() => setWindowNavigationOpen(false)} />}

      {formalFilesMode && state.route.kind === "files" ? <AppErrorBoundary
        scope="route"
        resetKey={routeBoundaryKey}
        resetAfterNavigation
        onBackToTasks={() => controller.navigate({ kind: "session" })}
        onOpenSettings={() => controller.navigate({ kind: "settings" })}
      >
        <Suspense fallback={<div id="main-content" className="app__main"><RouteLoading label={t("common.loading")} /></div>}>
          <WorkspaceFilesRoute
            controller={controller}
            route={state.route}
            session={activeSession!}
            target={activeTarget!}
            backend={activeBackend!}
            workspace={activeWorkspace!}
            reconnectDraft={filesDraftRef.current?.buffer}
            sessions={state.snapshot.sessions}
            banners={shellOverlays}
            chatPane={renderActiveSessionPane(true)}
            onChatPaneVisibilityChange={onFilesChatVisibilityChange}
            t={t}
            onError={setActionError}
            onArchiveSession={requestArchiveSession}
            onSelectionQuote={insertFileSelectionQuote}
            onImageToChat={activeImageAttachments ? insertFileAttachment : undefined}
            navigation={{
              appShortcutOverrides: shortcutOverrides,
              open: navigationOpen,
              mode: navigationMode,
              width: navigationWidth,
              onCloseDrawer: closeNavigation,
              onHide: () => setNavigationMode("hidden"),
              onCollapse: () => setNavigationMode("rail"),
              onExpand: () => setNavigationMode("expanded"),
              onResizePointerDown: beginNavigationResize,
              onResizePointerMove: moveNavigationResize,
              onResizePointerUp: (event) => finishNavigationResize(event),
              onResizePointerCancel: (event) => finishNavigationResize(event, true),
              onResizeKeyDown: handleNavigationResizeKey,
              onResetWidth: () => setWindowNavigationLayout({ mode: "expanded", width: NAVIGATION_DEFAULT_WIDTH }),
              onDisconnect: () => void controller.disconnect()
            }}
          />
        </Suspense>
      </AppErrorBoundary> : <div id="main-content" className="app__main" tabIndex={-1}>
        {shellOverlays}
        <AppErrorBoundary
          scope="route"
          resetKey={routeBoundaryKey}
          resetAfterNavigation
          onBackToTasks={() => controller.navigate({ kind: "session" })}
          onOpenSettings={state.route.kind === "settings" ? undefined : () => controller.navigate({ kind: "settings" })}
        >
          <Suspense fallback={<RouteLoading label={t("common.loading")} />}>
          {state.route.kind === "newSession" ? <NewSessionPage
            key={state.route.contactsDraft === undefined ? "new-session"
              : JSON.stringify([state.route.contactsDraft, state.activeProfile?.id, state.activeProfile?.serverId])}
            controller={controller}
            snapshot={state.snapshot}
            initialTargetId={state.route.targetId}
            initialDialogueBackendId={state.route.dialogueBackendId}
            recommendationNonce={state.route.recommendationNonce}
            initialModel={state.route.initialModel}
            contactsDraft={state.route.contactsDraft}
            projectPickerRequest={projectPickerRequest}
            onProjectPickerRequestConsumed={(requestId) => setProjectPickerRequest((current) => current?.requestId === requestId ? undefined : current)}
            regionCaptureAttachment={regionAttachment !== undefined && regionAttachment.owner === connectionOwner ? regionAttachment : undefined}
            onRegionCaptureConsumed={(id) => setRegionQueue(queue => queue.filter(item => item.id !== id))}
            navigationOpen={navigationOpen}
            t={t}
            onOpenNavigation={() => setWindowNavigationOpen(true)}
            onClose={() => state.route.kind === "newSession" && state.route.contactsDraft !== undefined
              ? controller.navigate({ kind: "settings" }, { exactHash: "#/settings/contacts" })
              : controller.navigate({ kind: "session" })}
            onSubmit={submitNewSession}
          /> : <>
          {state.route.kind === "session" && (activeSession === undefined ? (
            explicitSessionOwnerPending || backgroundTaskPending || state.connectionState === "connecting"
              ? <RouteLoading label={t("connection.connecting")} />
              : <EmptySessionPage
                  navigationOpen={navigationOpen}
                  linkedSessionRecoveryBody={state.route.sessionId === undefined
                    ? undefined
                    : state.route.profileId === undefined && state.route.serverId === undefined
                      ? t("nav.linkedTaskRecovery")
                      : state.error ?? t("nav.linkedTaskUnavailable")}
                  t={t}
                  onOpenNavigation={() => setWindowNavigationOpen(true)}
                  onOpenConnections={() => { window.location.hash = "#/settings/connections"; }}
                  onNewTask={() => controller.navigate({ kind: "newSession" })}
                />
          ) : <SessionSplitView
            layout={activeSession.archived || directedBackgroundTask ? {} : sessionSplitLayout}
            currentSessionId={activeSession.id}
            focusedSessionId={focusedSplitSessionId ?? activeSession.id}
            sessions={directedBackgroundTask ? [activeSession] : state.snapshot.sessions}
            t={t}
            conversationNames={splitTitles}
            renderPane={renderSessionSplitPane}
            onLayoutChange={commitSessionSplitLayout}
            onFocus={focusSplitSession}
            onVisibleSessionIdsChange={onSplitVisibleSessionIdsChange}
            onPreviewFocus={setFocusedSplitSessionId}
            onClose={closeSessionSplitPane}
            onDropSession={(sessionId, anchorId, side) => { if (!directedBackgroundTask) addSessionToSplit(sessionId, anchorId, side); }}
            onDropPartner={directedBackgroundTask || activeSession.archived ? undefined : (partner, anchor, side) =>
              dropPartnerInSplit(partner, id => addSessionToSplit(id, anchor, side), () => setLayoutNotice(t("partners.loadFailed")))}
          />)}
          {state.route.kind === "files" && <main className="empty-session-page"><EmptyState icon={<AlertTriangle />} title={t("workspace.filesLoadFailed")} body={t("workspace.noWorkspace")} action={<Button onClick={() => { const sessionId = activeSession?.id; controller.navigate(sessionId === undefined ? { kind: "session" } : { kind: "session", sessionId }); }}>{t("workspace.filesBack")}</Button>} /></main>}
          {state.route.kind === "schedules" && <SchedulesRoute controller={controller} route={state.route} t={t}
            runAction={runAction} onOpenNavigation={() => setWindowNavigationOpen(true)} prepareSessionRemoval={prepareWorktreeRemoval} />}
          {state.route.kind === "projects" && <ProjectsPage controller={controller} snapshot={state.snapshot} focusProjectId={state.route.projectId} t={t} runAction={runAction} onOpenNavigation={() => setWindowNavigationOpen(true)} prepareSessionRemoval={prepareWorktreeRemoval} />}
          {state.route.kind === "productFeedback" && <ProductFeedbackPage key={JSON.stringify([connectionOwner, state.route.sessionId])}
            bridge={productFeedbackBridge} serverId={state.activeProfile?.serverId} sourceSessionId={state.route.sessionId}
            locale={state.effectiveLocale} onClose={() => controller.navigate({ kind: "session", sessionId: state.route.kind === "productFeedback" ? state.route.sessionId : undefined })}
            onOpenIssue={url => runAction("feedback-issue", () => controller.openHttpLink(url, { forceExternal: true }))} />}
          {state.route.kind === "taskInbox" && <TaskInboxPage key={state.activeProfile?.id}
            snapshot={offlineInbox.offline ? { ...state.snapshot, sessions: state.snapshot.sessions.map(offlineInbox.project) } : state.snapshot}
            offline={offlineInbox.offline} pendingEntries={offlineInbox.entries} onCancel={id => runAction("inbox-cancel:" + id, () => offlineInbox.cancel(id))}
            t={t} locale={state.effectiveLocale} editable={inboxOwner !== undefined} navigationOpen={navigationOpen}
            onOpenNavigation={() => setWindowNavigationOpen(true)} onOpen={(session) => controller.navigate({ kind: "session", sessionId: session.id })}
            onSnooze={requestSessionSnooze} onDone={completeInboxTask} />}
          {state.route.kind === "partners" && (state.route.groupId === undefined
            ? <PartnersPage controller={controller} snapshot={state.snapshot} focusPartnerId={state.route.partnerId} preparation={state.route.preparation} t={t} onOpenNavigation={() => setWindowNavigationOpen(true)} />
            : state.route.groupId.startsWith("network:")
              ? <PartnerNetworkPage controller={controller} route={state.route.groupId} t={t} onOpenNavigation={() => setWindowNavigationOpen(true)} />
              : <PartnerGroupPage key={state.route.groupId} controller={controller} groupId={state.route.groupId} t={t} onOpenNavigation={() => setWindowNavigationOpen(true)} />)}
          {state.route.kind === "sharedTask" && <TaskSharingSession controller={controller} joinId={state.route.joinId} profileId={state.route.profileId} t={t} runAction={runAction} onOpenNavigation={() => setWindowNavigationOpen(true)} />}
          {state.route.kind === "tools" && <ToolsPage
            controller={controller}
            snapshot={state.snapshot}
            catalogProfileId={state.route.profileId}
            runtimeSessionId={state.route.profileId === undefined ? lastRuntimeSessionIdRef.current : undefined}
            selectedExtensionId={state.route.extensionId}
            recommendationNonce={state.route.recommendationNonce}
            selectedTab={state.route.tab}
            locale={state.effectiveLocale}
            t={t}
            runAction={runAction}
            onSelectExtension={(extensionId) => controller.navigate({ kind: "tools", ...(state.route.kind === "tools" && state.route.profileId ? { profileId: state.route.profileId } : {}), ...(extensionId === undefined ? { tab: "extensions" } : { extensionId }), ...(state.route.kind === "tools" && extensionId === state.route.extensionId && state.route.recommendationNonce !== undefined ? { recommendationNonce: state.route.recommendationNonce } : {}) })}
            onSelectTab={(tab) => controller.navigate({ kind: "tools", ...((tab === "extensions" || tab === "skills") && state.route.kind === "tools" && state.route.profileId ? { profileId: state.route.profileId } : {}), ...(tab === "browser" ? {} : { tab }) })}
            onOpenNavigation={() => setWindowNavigationOpen(true)}
          />}
          {state.route.kind === "extensionMainView" && (state.route.profileId !== undefined
            && (state.route.profileId !== state.activeProfile?.id || state.route.serverId !== state.activeProfile?.serverId)
            ? <p role="alert">{t("catalog.unavailable")}</p> : <ExtensionMainViewPage
            controller={controller}
            extensionId={state.route.extensionId}
            t={t}
            navigationOpen={navigationOpen}
            onOpenNavigation={() => setWindowNavigationOpen(true)}
            onOpenIndependent={(extensionId) => {
              openInspectorExtension(extensionId, "window", inspectorLayoutOwner(controller.state.activeProfile));
            }}
          />)}
          {state.route.kind === "settings" && <SettingsPage controller={controller} snapshot={state.snapshot} activeTargetId={settingsTargetIdRef.current} returnRoute={settingsReturnRouteRef.current} locale={state.effectiveLocale} t={t} runAction={runAction} onImportPortableSession={portableImportTargets.length === 0 ? undefined : () => { void choosePortableSessionImport(); }} />}
          </>}
          </Suspense>
        </AppErrorBoundary>
      </div>}

      <Suspense fallback={state.activeProfile === undefined ? null : (
        <div className="inspector-dock-layout" aria-hidden="true">
          {inspectorAttached ? <div className="inspector-dock-placeholder" data-edge={initialInspectorSide} /> : null}
        </div>
      )}>{<Inspector controller={controller} snapshot={state.snapshot} session={state.route.kind === "session" ? activeSession : undefined} workspace={activeWorkspace} timeline={activeTimeline} open={inspectorOpen} subagentFocusRequest={inspectorSubagentFocusRequest?.sessionId === activeSession?.id ? inspectorSubagentFocusRequest : undefined} turnReviewFocusRequest={inspectorTurnReviewFocusRequest?.sessionId === activeSession?.id ? inspectorTurnReviewFocusRequest : undefined} browserFocusRequest={state.browserInspectorFocusRequest?.sessionId === activeSession?.id ? state.browserInspectorFocusRequest : undefined} gamepadRequest={inspectorGamepadRequest?.sessionId === activeSession?.id ? inspectorGamepadRequest : undefined} onGamepadRequestConsumed={(requestId) => setInspectorGamepadRequest((current) => current?.requestId === requestId ? undefined : current)} t={t} runAction={runAction} onClose={() => void controller.setInspectorOpen(false)} onDetachedChange={setInspectorDetached} onSelectionQuote={insertFileSelectionQuote} />}</Suspense>
      {inspectorAttached && <button className="panel-scrim panel-scrim--inspector" type="button" aria-label={t("a11y.closeInspector")} onClick={() => void controller.setInspectorOpen(false)} />}

      <RenameSessionDialog
        session={renameSession}
        t={t}
        onClose={() => setRenameRequest(undefined)}
        onSuggest={renameSession !== undefined && state.snapshot.backends
          .find((backend) => backend.id === renameSession.backendId)
          ?.capabilities.get("session.ai_rename")?.supported === true
          ? async (signal) => {
              const source = controllerRef.current;
              if (!currentRenameSession(source)) throw new Error(t("common.unavailable"));
              return source.suggestSessionTitle(renameSession.id, signal);
            }
          : undefined}
        onRename={(name) => {
          const source = controllerRef.current;
          const session = currentRenameSession(source);
          setRenameRequest(undefined);
          if (!session || renameSubmitted.current) return;
          renameSubmitted.current = true;
          runAction(`rename:${session.id}`, () => source.renameSession(session.id, name));
        }}
      />
      {snoozeRequest && snoozeSession && <Suspense fallback={null}><TaskSnoozeDialog session={snoozeSession}
        t={t} locale={state.effectiveLocale} onClose={() => setSnoozeRequest(undefined)}
        onChoose={choice => applySnooze(snoozeRequest.sessionId, snoozeRequest.generation, choice, snoozeRequest.owner)} /></Suspense>}
      <TaskTagDialog
        session={taskTagSessionId === undefined ? undefined : state.snapshot.sessions.find((session) => session.id === taskTagSessionId)}
        catalog={state.snapshot.taskTags}
        catalogRevision={state.snapshot.taskTagCatalogRevision}
        controller={controller}
        t={t}
        onClose={() => setTaskTagSessionId(undefined)}
      />
      <ArchiveSessionDialog
        sessions={archiveRemoval?.sessions ?? []}
        preflight={archiveRemoval?.preflight}
        batch={archiveRemoval?.taskBatch}
        onRetry={() => {
          const request = archiveRemoval;
          setArchiveRemoval(undefined);
          if (request?.taskBatch) requestTaskBatch(request.taskBatch);
          else if (request !== undefined) requestArchiveSessions(request.sessions, request.onArchived);
        }}
        t={t}
        onClose={() => {
          removalRequestGenerationRef.current += 1;
          setArchiveRemoval(undefined);
        }}
        onArchive={() => {
          const request = archiveRemoval;
          removalRequestGenerationRef.current += 1;
          setArchiveRemoval(undefined);
          if (request !== undefined) runAction(
            `archive:${request.sessions.map((session) => session.id).join(",")}`,
            () => archiveSessionsNow(request.sessions, request.onArchived, request.preflight, request.taskBatch)
          );
        }}
      />
      <DeleteSessionDialog
        session={deleteRemoval?.sessions.length === 1 ? deleteRemoval.sessions[0] : undefined}
        preflight={deleteRemoval?.preflight}
        t={t}
        onClose={dismissDeleteSessions}
        onDelete={confirmDeleteSessions}
      />
      <BulkDeleteSessionDialog
        sessions={deleteRemoval !== undefined && deleteRemoval.sessions.length > 1 ? deleteRemoval.sessions : []}
        preflight={deleteRemoval?.preflight}
        t={t}
        onClose={dismissDeleteSessions}
        onDelete={confirmDeleteSessions}
      />
      <PortableSessionDialogHost
        controller={controller}
        snapshot={state.snapshot}
        locale={state.effectiveLocale}
        t={t}
        exportSession={portableExportSession}
        importRequest={portableImportRequest}
        connectionOwner={portableImportOwner?.key}
        defaultTargetId={settingsTargetIdRef.current}
        worktreeSupportedTargetIds={portableWorktreeTargetIds}
        onCloseExport={() => setPortableExportSession(undefined)}
        onCopyToNode={controller.taskCopy && portableExportSession && taskCopySourceSupported(portableExportSession, state.snapshot)
          ? () => {
            setTaskCopyRequest({ owner: controller.taskCopy!.owner, session: portableExportSession });
            setPortableExportSession(undefined);
          } : undefined}
        onCloseImport={(requestId) => setPortableImportRequest(current => current?.id === requestId ? undefined : current)}
        onExported={(fidelity, status) => setLayoutNotice(t(status === "dispatched"
          ? fidelity === "full" ? "portable.downloadRequested"
            : fidelity === "partial" ? "portable.downloadRequestedPartial" : "portable.downloadRequestedProductOnly"
          : fidelity === "full" ? "portable.exported"
            : fidelity === "partial" ? "portable.exportedPartial" : "portable.exportedProductOnly"))}
        onOpenTask={(sessionId) => {
          setPortableImportRequest(undefined);
          controller.navigate({ kind: "session", sessionId });
        }}
      />
      {controller.taskCopy && taskCopyRequest && taskCopyRequest.owner === controller.taskCopy.owner && <TaskCopyDialog
        key={JSON.stringify([taskCopyRequest.owner, taskCopyRequest.session.id, taskCopyRequest.session.generation.toString()])}
        api={controller.taskCopy}
        session={taskCopyRequest.session}
        t={t}
        onClose={() => setTaskCopyRequest(undefined)}
        openTask={controller.openMachineSession}
      />}
      {pendingRunningMoves.size > 0 && <div className="running-move-banners" role="status" aria-live="polite">
        {[...pendingRunningMoves.values()].map((pending) => (
          <div key={pending.sessionId} className="running-move-banner">
            <span>{t(pending.mode === "stopNow" ? "session.moveRunningStopping" : "session.moveRunningWaiting", {
              name: pending.sessionName,
              destination: pending.destinationName
            })}</span>
            <Button tone="ghost" onClick={() => setPendingRunningMoves((current) => {
              const next = new Map(current);
              next.delete(pending.sessionId);
              return next;
            })}>{t("session.moveRunningCancel")}</Button>
          </div>
        ))}
      </div>}
      <Modal
        open={runningMoveDialog !== undefined}
        title={t("session.moveRunningTitle")}
        description={runningMoveDialog === undefined ? undefined : t(
          runningMoveDialog.teamSessionIds.length > 0 ? "session.moveRunningTeamBody" : "session.moveRunningBody",
          { name: runningMoveDialog.session.name, destination: runningMoveDialog.destinationName }
        )}
        size="small"
        onClose={() => setRunningMoveDialog(undefined)}
      >
        <div className="modal__actions">
          <Button onClick={() => setRunningMoveDialog(undefined)}>{t("common.cancel")}</Button>
          <Button onClick={() => confirmRunningTaskMove("afterTurn")}>{t("session.moveRunningAfterTurn")}</Button>
          <Button tone="primary" onClick={() => confirmRunningTaskMove("stopNow")}>{t("session.moveRunningStopNow")}</Button>
        </div>
      </Modal>
      {!auxiliaryApplicationWindow && <TaskSharingInvitationDialog controller={controller} t={t} />}
      {portableImportTargets.length > 0 && <PortableSessionDropTarget
        label={t("portable.importEntryBody")}
        onFile={openPortableSessionImportFile}
      />}
    </div>
    </TaskActivityProvider>
    </ProjectLinkContext.Provider>
    </PartnerAvatarProvider>
    </PartnerConversationScope>
    </DesktopPageSearchTextAccess.Provider>
  );
}

function sessionForTaskRoute(state: ControllerState, sessionId: string): SessionView | undefined {
  const listed = state.snapshot.sessions.find(session => session.id === sessionId);
  if (state.route.kind !== "session" || state.route.sessionId !== sessionId || state.route.backgroundExtensionId === undefined) return listed;
  const scoped = extensionBackgroundTaskForRoute(state)?.view;
  if (scoped === undefined) return undefined;
  if (listed !== undefined && state.snapshot.cursor >= scoped.cursor) return listed.state === "closed" ? undefined : listed;
  return scoped.session;
}

interface RemotePartnerPaneProps {
  readonly onCopyTaskLink: (session: SessionView, profileId: string) => void;
  readonly onOpenSessionWindow: (session: SessionView, profileId: string) => void;
  readonly home: AppController;
  readonly target: SplitConversation;
  readonly t: Parameters<typeof SessionSplitView>[0]["t"];
  readonly runAction: RunAction;
  readonly workerReceipts: WorkerAttentionReceipts;
  readonly onOpenNavigation: () => void;
}

function RemotePartnerPane(props: RemotePartnerPaneProps) {
  const { home, target, t } = props;
  const remote = home.state.profiles.find(profile => partnerSourceKey(profile) === target.source);
  const live = remote && home.state.remoteMachineSnapshots?.[remote.id];
  const directory = home.state.partnerSources?.find(item => item.key === target.source);
  const [binding, setBinding] = useState<RemotePartnerBinding>();
  // A periodic roster read may be in flight while this independent event stream
  // is still connected. Only an already verified pane can keep its editor then.
  const row = directory?.status === "online" || directory?.status === "loading" && binding?.isCurrent()
    ? directory.rows.find(item => item.id === target.id) : undefined;
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const homeRef = useRef(home);
  homeRef.current = home;
  const epoch = live && partnerSourceKey(live.profile) === target.source ? live.epoch : undefined;
  const revision = row?.initializationState === "ready" ? row.revision : undefined;
  // Starting the remote runtime may replace its binding even before the
  // first send. Retire the old editor and verify the canonical link again.
  const generation = binding && live?.snapshot.sessions.find(session => session.id === binding.sessionId)?.generation;
  useLayoutEffect(() => {
    if (binding && binding.epoch === epoch && generation !== undefined && generation !== binding.sessionGeneration) {
      setRetry(value => value + 1);
    }
  }, [binding, epoch, generation]);
  useLayoutEffect(() => {
    setFailed(false);
    setBinding(undefined);
    if (epoch === undefined || revision === undefined) return;
    const request = new AbortController();
    const bind = homeRef.current.bindRemotePartner;
    if (!bind) return;
    void bind(target.source, target.id, request.signal).then(result => {
      if (request.signal.aborted) return;
      if (!result.isCurrent() || result.epoch !== epoch || partnerSourceKey(result.profile) !== target.source
        || result.partnerId !== target.id || result.revision !== revision) setFailed(true);
      else setBinding(result);
    }).catch(() => { if (!request.signal.aborted) setFailed(true); });
    return () => request.abort();
  }, [target.source, target.id, epoch, revision, retry]);
  if (live && binding && binding.epoch === epoch && revision === binding.revision && binding.isCurrent()) {
    return <BoundPartnerPane {...props} key={JSON.stringify([epoch, binding.sessionId, String(binding.sessionGeneration)])} binding={binding} live={live} />;
  }
  return <main className="empty-session-page">{failed || !live || !row || binding
    ? <><p role="status">{t("workbench.sourceUnavailable")}</p>
      <Button onClick={() => setRetry(value => value + 1)}>{t("common.retry")}</Button></>
    : <Spinner label={t("common.loading")} />}</main>;
}

function BoundPartnerPane({ home, binding, live, target, workerReceipts, t, runAction, onOpenNavigation, onCopyTaskLink, onOpenSessionWindow }:
  RemotePartnerPaneProps & { binding: RemotePartnerBinding; live: RemoteMachineLiveSnapshot }) {
  const { profile, sessionId } = binding;
  const currentHome = useRef(home);
  currentHome.current = home;
  const navigate = useCallback<AppController["navigate"]>((route, options) => {
    const current = () => binding.isCurrent() && !options?.signal?.aborted && options?.isCurrent?.() !== false;
    if (!current()) { options?.onSettled?.(); return; }
    runAction("open-remote-conversation", async () => {
      try {
        const destination = route.kind === "session" || route.kind === "files" ? route.sessionId : undefined;
        if (!destination) throw new Error(t("nav.linkedTaskSourceUnavailable"));
        await currentHome.current.openMachineSession(profile.id, destination, {
          serverId: profile.serverId, isCurrent: current,
          ...(route.kind === "session" ? { messageId: route.messageId, messageEventId: route.messageEventId }
            : route.kind === "files" ? { files: route } : {})
        });
      } finally { options?.onSettled?.(); }
    });
  }, [binding, profile, runAction, t, target.source]);
  const input = useMemo(() => ({ binding, snapshot: live.snapshot, preferences: home.state.preferences, navigate,
    openConversationLink: (value: string, newWindow: boolean, signal?: AbortSignal) =>
      currentHome.current.openConversationLink!(value, newWindow, signal) }),
    [binding, live.snapshot, home.state.preferences, navigate]);
  const controller = useAppController(input);
  const settings = () => {
    if (binding.isCurrent() && home.openSourcePartner) {
      runAction("open-remote-partner-settings", () => home.openSourcePartner!(target.source, target.id, "settings"));
    }
  };
  return <SplitSessionPaneHost controller={controller} sessionId={sessionId} foregroundVisible={document.visibilityState === "visible"}
    workerReceipts={workerReceipts} allowSplitMessageDelete={false} navigationOpen t={t}
    runAction={runAction} onOpenNavigation={onOpenNavigation}
    onRename={settings} onArchive={settings} onDelete={settings} movingSessionProject={false}
    onCopyTaskLink={session => onCopyTaskLink(session, profile.id)}
    onOpenSessionWindow={session => onOpenSessionWindow(session, profile.id)} />;
}

function SplitSessionPaneHost({ controller, sessionId, foregroundVisible, workerReceipts, allowSplitMessageDelete, onSplitMessageForkOpened, navigationOpen, t, runAction, onOpenNavigation, onRename, onManageTaskTags, onPin, onArchive, onPrefetchRemoval, onDelete, onMoveSessionProject, onCopyToAnotherNode, onOpenProjectSettings, movingSessionProject, onCopyTaskLink, onExportPortableSession, onSplitSession, onOpenSessionWindow, onOpenTurnReview }: {
  readonly controller: AppController;
  readonly sessionId: string;
  readonly foregroundVisible: boolean;
  readonly workerReceipts: WorkerAttentionReceipts;
  readonly allowSplitMessageDelete: boolean;
  readonly onSplitMessageForkOpened?: (completion: MessageForkCompletion) => void;
  readonly navigationOpen: boolean;
  readonly t: (key: Parameters<typeof translate>[1], values?: Parameters<typeof translate>[2]) => string;
  readonly runAction: RunAction;
  readonly onOpenNavigation: () => void;
  readonly onRename: (session: SessionView) => void;
  readonly onManageTaskTags?: (session: SessionView) => void;
  readonly onPin?: (session: SessionView) => void;
  readonly onArchive: (session: SessionView) => void;
  readonly onPrefetchRemoval?: (session: SessionView) => void;
  readonly onDelete: (session: SessionView) => void;
  readonly onMoveSessionProject?: (session: SessionView, placement: SessionProjectNavigationPlacement) => void;
  readonly onCopyToAnotherNode?: (session: SessionView) => void;
  readonly onOpenProjectSettings?: (projectId: string) => void;
  readonly movingSessionProject: boolean;
  readonly onCopyTaskLink: (session: SessionView) => void;
  readonly onExportPortableSession?: (session: SessionView) => void;
  readonly onSplitSession?: (session: SessionView, side: "right" | "bottom") => void;
  readonly onOpenSessionWindow: (session: SessionView) => void;
  readonly onOpenTurnReview?: (session: SessionView, changeSetId: string, selectedPath?: string) => void;
}): JSX.Element | null {
  const { snapshot, connectionState } = controller.state;
  const session = snapshot.sessions.find((candidate) => candidate.id === sessionId);
  const controllerRef = useRef(controller);
  controllerRef.current = controller;
  const [history, setHistory] = useState<ActiveTimelineHistory>();
  const historyRevision = snapshot.timelineHistoryRevisionBySession.get(sessionId) ?? 0n;
  const nativeOwner = nativePageOwner(controller.state, session);
  const requestPage = useCallback(async (beforeCursor: TimelineHistoryCursorView | undefined, reset: boolean): Promise<void> => {
    const generation = snapshot.generation;
    const state = controllerRef.current.state;
    setHistory((current) => reset || current?.sessionId !== sessionId || current.generation !== generation
      || current.historyRevision !== historyRevision
      ? { sessionId, generation, historyRevision, items: [], initialized: false, loading: true,
        nativePage: confirmedNativePage(state, session, current) }
      : { ...current, loading: true });
    try {
      const page = await controllerRef.current.loadSessionTimelinePage(sessionId, beforeCursor, 240);
      setHistory((current) => {
        if (current?.sessionId !== sessionId || current.generation !== generation
          || current.historyRevision !== historyRevision) return current;
        return {
          sessionId,
          generation,
          historyRevision,
          nativePage: reset && nativeOwner && page.nativeMarkers?.length
            ? { owner: nativeOwner, markers: page.nativeMarkers, items: page.items } : undefined,
          items: reset ? page.items : mergeTimelineWindows(current.items, page.items),
          ...(page.nextBeforeCursor === undefined ? {} : { nextBeforeCursor: page.nextBeforeCursor }),
          initialized: true,
          loading: false
        };
      });
    } catch (error) {
      setHistory((current) => current?.sessionId !== sessionId || current.generation !== generation
        || current.historyRevision !== historyRevision
        ? current
        : { ...current, nativePage: undefined, loading: false, error: messageOf(error, t("error.unexpected")) });
    }
  }, [historyRevision, nativeOwner, sessionId, snapshot.generation, t]);
  useEffect(() => {
    if (session === undefined || connectionState !== "connected") return;
    void requestPage(undefined, true);
  }, [connectionState, historyRevision, requestPage, session?.id]);
  const recent = snapshot.timelineBySession.get(sessionId) ?? EMPTY_TIMELINE;
  const currentHistory = history?.sessionId === sessionId
    && history.generation === snapshot.generation
    && history.historyRevision === historyRevision
    ? history
    : undefined;
  useViewedWorkerAttention(controller, session, currentHistory, foregroundVisible, workerReceipts);
  if (session === undefined) return null;
  const pageItems = currentHistory?.initialized || currentHistory?.items.length
    ? currentHistory.items : confirmedNativePage(controller.state, session, history)?.items;
  const timeline = pageItems === undefined ? recent : mergeTimelineWindows(recent, pageItems);
  const target = snapshot.targets.find((candidate) => candidate.id === session.targetId);
  const backend = snapshot.backends.find((candidate) => candidate.id === session.backendId);
  const reviewer = reviewRunForReviewerSession(snapshot.reviewRuns, session.id);
  const workspaceId = session.localWorkspace?.workspaceId ?? (session.worktree === undefined
    ? target?.workspaceId
    : session.worktree.state === "active" && !session.worktree.checkoutPending ? session.worktree.workspaceId : undefined);
  const workspace = workspaceId === undefined ? undefined : snapshot.workspaces.find((candidate) => candidate.id === workspaceId);
  const interactions = [...snapshot.interactions]
    .filter((interaction) => interaction.sessionId === sessionId)
    .sort((left, right) => interactionPriority(left.kind) - interactionPriority(right.kind) || left.createdAt - right.createdAt);
  const loadEarlier = async (): Promise<void> => {
    if (currentHistory?.loading === true) return;
    if (currentHistory?.initialized === true && currentHistory.nextBeforeCursor === undefined) return;
    await requestPage(currentHistory?.nextBeforeCursor, currentHistory?.initialized !== true);
  };
  return <SessionPane
    controller={controller}
    session={session}
    target={target}
    backend={backend}
    reviewReadOnly={reviewer !== undefined}
    composerAutoFocus={false}
    allowSplitMessageDelete={allowSplitMessageDelete}
    onSplitMessageForkOpened={onSplitMessageForkOpened}
    models={snapshot.models}
    timeline={timeline}
    timelineHasEarlier={currentHistory === undefined || !currentHistory.initialized || currentHistory.nextBeforeCursor !== undefined}
    timelineHistoryLoading={currentHistory?.loading ?? connectionState === "connected"}
    timelineHistoryError={currentHistory?.error}
    onLoadEarlierTimeline={loadEarlier}
    extensionWidgets={snapshot.extensionWidgetsBySession.get(sessionId) ?? []}
    extensionStatuses={snapshot.extensionStatusesBySession.get(sessionId) ?? []}
    queue={snapshot.queue}
    queueControl={snapshot.queueControls.find((control) => control.sessionId === sessionId)}
    workspace={workspace}
    extraDirectories={snapshot.extraDirectories}
    resources={snapshot.resources}
    commandRefreshSignal={snapshot.commands}
    interaction={interactions[0]}
    remainingInteractions={Math.max(0, interactions.length - 1)}
    navigationOpen={navigationOpen}
    inspectorOpen={false}
    inspectorAvailable={false}
    t={t}
    runAction={runAction}
    onOpenNavigation={onOpenNavigation}
    onOpenInspector={() => undefined}
    onRename={() => onRename(session)}
    onManageTaskTags={onManageTaskTags && (() => onManageTaskTags(session))}
    onPin={onPin && (() => onPin(session))}
    onArchive={() => onArchive(session)}
    onPrefetchRemoval={onPrefetchRemoval && (() => onPrefetchRemoval(session))}
    onDelete={() => onDelete(session)}
    onMoveSessionProject={onMoveSessionProject && (placement => onMoveSessionProject(session, placement))}
    onCopyToAnotherNode={onCopyToAnotherNode === undefined || !taskCopySourceSupported(session, snapshot) ? undefined : () => onCopyToAnotherNode(session)}
    onOpenProjectSettings={onOpenProjectSettings}
    movingSessionProject={movingSessionProject}
    onCopyTaskLink={() => onCopyTaskLink(session)}
    onExportPortableSession={onExportPortableSession && (() => onExportPortableSession(session))}
    onSplitSession={onSplitSession && (side => onSplitSession(session, side))}
    onOpenSessionWindow={() => onOpenSessionWindow(session)}
    onOpenTurnReview={reviewer === undefined && onOpenTurnReview ? (changeSetId, selectedPath) => onOpenTurnReview(session, changeSetId, selectedPath) : undefined}
  />;
}

function LoadingScreen({ label, body }: { readonly label: string; readonly body: string }): JSX.Element {
  return <main className="full-state" aria-busy="true"><div className="loading-avatar" aria-hidden="true" /><Spinner label={label} /><h1>{label}</h1><p>{body}</p></main>;
}

function RouteLoading({ label }: { readonly label: string }): JSX.Element {
  return <main className="route-loading" aria-busy="true"><div className="loading-avatar loading-avatar--route" aria-hidden="true" /><Spinner label={label} /><span>{label}</span></main>;
}

function ConnectingScreen({ controller, t }: { readonly controller: ReturnType<typeof useAppController>; readonly t: (key: Parameters<typeof translate>[1]) => string }): JSX.Element {
  return <main className="full-state" aria-busy="true"><div className="loading-avatar" aria-hidden="true" /><Spinner label={t("connection.connecting")} /><h1>{t("connection.connecting")}</h1><p>{controller.state.activeProfile?.name}<br /><span>{controller.state.activeProfile?.origin}</span></p><Button tone="ghost" onClick={() => void controller.disconnect()}>{t("common.cancel")}</Button></main>;
}

function UnavailableScreen({ controller, t, error, onOpenInbox }: { readonly controller: ReturnType<typeof useAppController>; readonly t: (key: Parameters<typeof translate>[1]) => string; readonly onOpenInbox?: () => void; readonly error?: string }): JSX.Element {
  const profile = controller.state.activeProfile;
  return <main className="full-state"><div className="full-state__error"><ServerCrash aria-hidden="true" /></div><h1>{t("connection.failed")}</h1><p>{error ?? t("error.snapshotUnavailable")}</p><div className="full-state__actions">{profile !== undefined && <Button tone="primary" onClick={() => void controller.connect(profile)}><RefreshCcw aria-hidden="true" />{t("connection.reconnect")}</Button>}{onOpenInbox && <Button onClick={onOpenInbox}>{t("inbox.title")}</Button>}<Button onClick={() => void controller.disconnect()}>{t("common.back")}</Button></div></main>;
}

function EmptySessionPage({ navigationOpen, linkedSessionRecoveryBody, t, onOpenNavigation, onOpenConnections, onNewTask }: { readonly navigationOpen: boolean; readonly linkedSessionRecoveryBody?: string; readonly t: (key: Parameters<typeof translate>[1]) => string; readonly onOpenNavigation: () => void; readonly onOpenConnections: () => void; readonly onNewTask: () => void }): JSX.Element {
  return <main className="empty-session-page"><header>{!navigationOpen && <IconButton label={t("a11y.openNavigation")} onClick={onOpenNavigation}><Menu aria-hidden="true" /></IconButton>}</header>{linkedSessionRecoveryBody !== undefined ? <EmptyState icon={<AlertTriangle />} title={t("nav.linkedTaskUnavailable")} body={linkedSessionRecoveryBody} action={<div className="full-state__actions"><Button tone="primary" onClick={onOpenNavigation}>{t("a11y.openNavigation")}</Button><Button onClick={onOpenConnections}>{t("settings.connections")}</Button></div>} /> : <EmptyState icon={<Sparkles />} title={t("session.emptyTitle")} body={t("session.emptyBody")} action={<Button tone="primary" onClick={onNewTask}><CirclePlus aria-hidden="true" />{t("nav.newTask")}</Button>} />}</main>;
}

function timelineHistoryCursorKey(cursor: TimelineHistoryCursorView): string {
  return `${cursor.generation}:${cursor.sequence}:${cursor.opaqueToken}`;
}

export function reserveMessageDeepLinkHistoryPage(
  search: MessageDeepLinkHistorySearch,
  nextCursor: TimelineHistoryCursorView
): boolean {
  const cursorKey = timelineHistoryCursorKey(nextCursor);
  if (search.pageRequests >= MAXIMUM_MESSAGE_DEEP_LINK_HISTORY_PAGES
    || search.seenCursors.has(cursorKey)
    || search.lastCursor !== undefined && (
      nextCursor.generation !== search.lastCursor.generation
      || nextCursor.sequence >= search.lastCursor.sequence
    )) return false;
  search.pageRequests += 1;
  search.seenCursors.add(cursorKey);
  search.lastCursor = nextCursor;
  return true;
}

function uniqueSessions(sessions: readonly SessionView[]): readonly SessionView[] {
  const seen = new Set<string>();
  return sessions.filter((session) => {
    if (seen.has(session.id)) return false;
    seen.add(session.id);
    return true;
  });
}

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function interactionPriority(kind: InteractionView["kind"]): number {
  if (kind === "plan") return 0;
  if (kind === "permission") return 1;
  if (kind === "question") return 2;
  return 3;
}

function shortcutBlocked(event: KeyboardEvent): boolean {
  return document.body.classList.contains("modal-open") || event.target instanceof Element && event.target.closest("[inert]") !== null;
}

const MUTED_SESSIONS_KEY_PREFIX = "joko:muted-sessions:v1:";

function readMutedSessions(ownerId: string | undefined): Set<string> {
  if (!ownerId || typeof window === "undefined") return new Set();
  try {
    const raw = window.localStorage.getItem(`${MUTED_SESSIONS_KEY_PREFIX}${encodeURIComponent(ownerId)}`);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((item): item is string => typeof item === "string")) : new Set();
  } catch { return new Set(); }
}

export function isSessionNotificationMuted(ownerId: string | undefined, sessionId: string): boolean {
  return readMutedSessions(ownerId).has(sessionId);
}

export function toggleSessionNotificationMuted(ownerId: string | undefined, sessionId: string): boolean {
  if (!ownerId || typeof window === "undefined") return false;
  const muted = readMutedSessions(ownerId);
  const nextMuted = !muted.has(sessionId);
  if (nextMuted) muted.add(sessionId);
  else muted.delete(sessionId);
  try {
    window.localStorage.setItem(`${MUTED_SESSIONS_KEY_PREFIX}${encodeURIComponent(ownerId)}`, JSON.stringify([...muted].slice(-512)));
  } catch { /* ignore storage errors */ }
  return nextMuted;
}

function zoomShortcutBlockedTarget(target: EventTarget | null): boolean {
  const element = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  if (element === null) return false;
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) return true;
  return element.closest("[contenteditable='true'], .ProseMirror, .cm-editor, .cm-content, .cm-scroller, [role='textbox']") !== null;
}

function useSessionSwitchShortcut(
  id: Extract<AppShortcutId, `switch-session-${number}`>,
  slot: number,
  controller: AppController,
  route: AppController["state"]["route"],
  navigationOpen: boolean,
  overrides: AppShortcutOverrides
): void {
  useAppShortcut(id, overrides, (event) => {
    if (shortcutBlocked(event) || !navigationOpen) return false;
    const visibleSessionButtons = [...document.querySelectorAll<HTMLElement>(".sidebar [data-session-id], .workspace-session-tabs-bar [data-session-id]")]
      .filter((element) => element.getClientRects().length > 0
        && element.closest("[aria-hidden='true'], [inert]") === null);
    const target = sidebarSessionElementsInVisualOrder(visibleSessionButtons)[slot];
    if (target?.dataset.sessionId === undefined) return false;
    const sessionId = target.dataset.sessionId;
    if (target.dataset.machineProfile !== undefined) {
      target.click();
      return true;
    }
    controller.navigate(route.kind === "files"
      ? {
          kind: "files",
          sessionId,
          ...(route.file === undefined ? {} : { file: route.file }),
          ...(route.search === undefined ? {} : { search: route.search }),
          ...(route.line === undefined ? {} : { line: route.line })
        }
      : { kind: "session", sessionId });
    return true;
  });
}
