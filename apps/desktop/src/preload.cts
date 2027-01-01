import type { DesktopRemoteDesktopViewerOwner, MenubarState, MenubarSettings, DesktopMenubarSnapshot, DesktopMenubarAction, ListDesktopLocalAgentsResponse } from "@joko/contracts";
import type { DesktopLocalAsrApi, DesktopSpeakerApi } from "@joko/contracts";
import type { DesktopAppearanceBridge, DesktopAppearanceRequest } from "@joko/contracts";
import type { PerformanceRecordingCommand, PerformanceRecordingPhase } from "./performance-recording.js";
import type {
  DesktopAppInfo,
  DesktopCodeHostLoginScope,
  DesktopCodeHostLoginState,
  DesktopAttentionKey,
  DesktopApplicationMenuCommand,
  DesktopApplicationMenuConfigurationPatch,
  DesktopDiscoveredNode,
  DesktopDeepLinkAcknowledgement,
  DesktopDeepLinkDelivery,
  DesktopExtensionWindowOpenResult,
  DesktopExtensionWindowOwner,
  DesktopExtensionLibraryBeginSaveRequest,
  DesktopExtensionLibraryClipboardRequest,
  DesktopExtensionLibraryCommitSaveRequest,
  DesktopExtensionLibraryLocationSelection,
  DesktopExtensionLibraryRevealRequest,
  DesktopExtensionLibrarySaveSelection,
  DesktopExtensionLibrarySaveSource,
  DesktopDeepLinkNavigation,
  DesktopDeepLinkSettingsSection,
  DesktopFile,
  DesktopGlobalVoiceAccessibilitySnapshot,
  DesktopGlobalVoiceInputMonitoringSnapshot,
  DesktopGlobalVoiceShortcutRecoverySnapshot,
  DesktopGlobalVoiceCommand,
  DesktopGlobalVoiceCommitRequest,
  DesktopGlobalVoiceShortcutPreference,
  DesktopGlobalVoiceShortcutResult,
  WaylandVoiceStatus,
  WaylandVoiceConfiguration,
  DesktopGlobalVoiceStatus,
  DesktopKeepAwakeSettings,
  DesktopLoginItemState,
  DesktopMainWindowCloseSettings,
  DesktopMainWindowCloseSettingsChange,
  DesktopWallpaperSettings,
  DesktopWallpaperSettingsChange,
  DesktopWallpaperImportResult,
  DesktopLocale,
  DesktopSystemLocale,
  DesktopManagedOrchestratorConnection,
  DesktopManagedOrchestratorStatus,
  DesktopRemoteDesktopPermissions,
  DesktopRemoteDesktopSnapshot,
  DesktopMicrophonePermissionSnapshot,
  DesktopMicrophoneReleaseReason,
  DesktopNativeTaskStatusAction,
  DesktopNativeTaskStatusDisplay,
  DesktopNativeTaskStatusSoundChoice,
  DesktopNativeTaskStatusSoundFileSelection,
  DesktopNativeTaskStatusSoundId,
  DesktopNativeTaskStatusSettings,
  DesktopNativeTaskStatusSnapshot,
  DesktopNativeGamepadClientState,
  DesktopNativeGamepadDevice,
  DesktopNativeGamepadSnapshot,
  DesktopNotification,
  DesktopPageSearchRequest,
  DesktopPageSearchResult,
  DesktopPageSearchStopAction,
  DesktopProjectDirectoryRequest,
  DesktopProjectDirectorySelection,
  DesktopProviderModelRefreshLifecycleHint,
  DesktopSaveFileRequest,
  DesktopWorkspaceDirectoryDownloadRequest,
  DesktopCopyFileRequest,
  DesktopCopyFileResult,
  DesktopOpenFileRequest,
  DesktopOpenFileResult,
  DesktopListOpenWithAppsRequest,
  DesktopListOpenWithAppsResult,
  DesktopOpenFileWithAppRequest,
  DesktopRevealArtifactSourceRequest,
  DesktopRevealArtifactSourceResult,
  DesktopWorkspaceFileSourceRequest,
  DesktopWorkspaceFileSourceResult,
  DesktopRuntimeProcessMonitorOpenResult,
  DesktopRuntimeProcessMonitorBackend,
  DesktopRuntimeProcessMonitorOwner,
  DesktopRuntimeProcessMonitorProcess,
  DesktopRuntimeProcessMonitorRequest,
  DesktopRuntimeProcessMonitorResponse,
  DesktopRuntimeProcessMonitorSession,
  DesktopRuntimeProcessSample,
  DesktopSessionDragPreviewRequest,
  DesktopPartnerWindowOwner,
  DesktopSessionWindowDropResult,
  DesktopSessionWindowContext,
  DesktopSessionWindowOpenRequest,
  DesktopSessionWindowOpenResult,
  DesktopUpdateAutoRelaunchSettings,
  DesktopUpdateCheckResult,
  DesktopUpdateChannelProbeResult,
  DesktopUpdateChannelRelaunchRequest,
  DesktopUpdateChannelSettings,
  DesktopUpdateRelaunchRequest,
  DesktopUpdateRelaunchResult,
  DesktopUpdateStatus,
  DesktopWindowInteractionSettings
} from "./channels.js";
import type { IpcRendererEvent } from "electron";
import type { StreamBridgeRequest } from "@jokoagent/linkspan-core/stream";

const { contextBridge, ipcRenderer } = require("electron") as typeof import("electron");
const wallpaperContract = require("@joko/contracts/wallpaper-playlist") as typeof import("@joko/contracts");
const nativeTaskStatusContract = require("./native-task-status-contract.js") as typeof import("./native-task-status-contract.js");

// Keep the sandbox preload self-contained at runtime: sandboxed preloads use
// Electron's restricted CommonJS loader and cannot require the ESM channels
// module. The `satisfies` check makes channel drift a compile-time failure.
const DESKTOP_CHANNELS = {
  codeHostLoginStatus: "joko:code-host-login:status",
  codeHostLoginStart: "joko:code-host-login:start",
  codeHostLoginCancel: "joko:code-host-login:cancel",
  localAgentsList: "joko:local-agents:list",
  reviewBrowserHost: "joko:browser:review-host",
  localAgentsReview: "joko:local-agents:review",
  localAgentsPrompt: "joko:local-agents:prompt",
  localAgentsAnswer: "joko:local-agents:answer",
  localAgentsSetVisibleSessions: "joko:local-agents:set-visible-sessions",
  localAgentsRevoke: "joko:local-agents:revoke",
  windowMinimize: "joko:window:minimize",
  windowPluginVisibility: "joko:window:plugin-visibility",
  windowToggleMaximize: "joko:window:toggle-maximize",
  windowToggleFullscreen: "joko:window:toggle-fullscreen",
  windowSetZoomFactor: "joko:window:set-zoom-factor",
  windowMirrorTheme: "joko:window:mirror-theme",
  windowClose: "joko:window:close",
  sessionWindowOpen: "joko:session-window:open",
  sessionWindowGetOwner: "joko:session-window:owner:get",
  partnerWindowOpen: "joko:partner-window:open",
  partnerWindowMessage: "joko:partner-window:message",
  partnerWindowGetOwner: "joko:partner-window:owner:get",
  extensionWindowOpen: "joko:extension-window:open",
  extensionLibraryPickLocation: "joko:extension-library:pick-location",
  projectPickDirectory: "joko:project:pick-directory",
  extensionLibraryReveal: "joko:extension-library:reveal",
  extensionLibraryBeginSave: "joko:extension-library:save:begin",
  extensionLibraryCommitSave: "joko:extension-library:save:commit",
  extensionLibraryCancelSave: "joko:extension-library:save:cancel",
  extensionLibraryClipboardWrite: "joko:extension-library:clipboard-write",
  sessionDragPreviewBegin: "joko:session-drag-preview:begin",
  sessionDragPreviewEnd: "joko:session-drag-preview:end",
  sessionWindowOpenIfDroppedOutside: "joko:session-window:open-if-dropped-outside",
  runtimeProcessMonitorOpen: "joko:runtime-process-monitor:open",
  runtimeProcessMonitorRequest: "joko:runtime-process-monitor:request",
  runtimeProcessMonitorRespond: "joko:runtime-process-monitor:respond",
  runtimeProcessMonitorRetire: "joko:runtime-process-monitor:retire",
  runtimeProcessMonitorSampleDesktop: "joko:runtime-process-monitor:sample-desktop",
  runtimeProcessDiagnosticsGetOwner: "joko:runtime-process-diagnostics:owner:get",
  runtimeProcessDiagnosticsRequest: "joko:runtime-process-diagnostics:request",
  runtimeProcessDiagnosticsResponse: "joko:runtime-process-diagnostics:response",
  runtimeProcessDiagnosticsRetired: "joko:runtime-process-diagnostics:retired",
  runtimeProcessDiagnosticsRetiredAcknowledge: "joko:runtime-process-diagnostics:retired:acknowledge",
  layoutReset: "joko:layout:reset",
  layoutInspectorWidth: "joko:layout:inspector-width",
  layoutResetBroadcast: "joko:layout:reset-broadcast",
  windowInteractionGet: "joko:window-interaction:get",
  windowInteractionSet: "joko:window-interaction:set",
  windowInteractionChanged: "joko:window-interaction:changed",
  mainWindowCloseSettingsGet: "joko:main-window-close-settings:get",
  mainWindowCloseSettingsSet: "joko:main-window-close-settings:set",
  mainWindowCloseSettingsChanged: "joko:main-window-close-settings:changed",
  wallpaperGet: "joko:wallpaper:get",
  wallpaperPlaylist: "joko:wallpaper:playlist",
  wallpaperSet: "joko:wallpaper:set",
  wallpaperImport: "joko:wallpaper:import",
  wallpaperRemove: "joko:wallpaper:remove",
  wallpaperReset: "joko:wallpaper:reset",
  wallpaperChanged: "joko:wallpaper:changed",
  pageSearchStart: "joko:page-search:start",
  pageSearchStop: "joko:page-search:stop",
  pageSearchResult: "joko:page-search:result",
  appGetInfo: "joko:app:get-info",
  preferredSystemLocaleGet: "joko:locale:preferred-system:get",
  applicationMenuCommand: "joko:application-menu:command",
  sessionHistoryNavigate: "joko:session-history:navigate",
  sessionHistorySwipe: "joko:session-history:swipe",
  applicationMenuConfigure: "joko:application-menu:configure",
  selectionContextMenuAddToChat: "joko:selection-context-menu:add-to-chat",
  selectionContextMenuSetLocale: "joko:selection-context-menu:set-locale",
  inspectorWindowReady: "joko:inspector-window:ready",
  inspectorWindowIdentity: "joko:inspector-window:identity",
  inspectorWindowActivate: "joko:inspector-window:activate",
  inspectorWindowMinimize: "joko:inspector-window:minimize",
  inspectorWindowToggleMaximize: "joko:inspector-window:toggle-maximize",
  inspectorWindowClose: "joko:inspector-window:close",
  inspectorWindowCloseRequested: "joko:inspector-window:close-requested",
  inspectorWindowClosed: "joko:inspector-window:closed",
  traySetIcon: "joko:tray:set-icon",
  notify: "joko:notify",
  attentionMark: "joko:attention:mark",
  attentionClear: "joko:attention:clear",
  mainDocumentOccurrenceGet: "joko:main-document:occurrence:get",
  nativeTaskStatusGetAvailability: "joko:native-task-status:availability:get",
  nativeTaskStatusGetSettings: "joko:native-task-status:settings:get",
  nativeTaskStatusSetSettings: "joko:native-task-status:settings:set",
  nativeTaskStatusSettingsChanged: "joko:native-task-status:settings:changed",
  nativeTaskStatusProjectionRequested: "joko:native-task-status:projection:requested",
  nativeTaskStatusGetDisplays: "joko:native-task-status:displays:get",
  nativeTaskStatusPreviewSound: "joko:native-task-status:sound:preview",
  nativeTaskStatusSelectSoundFile: "joko:native-task-status:sound:select-file",
  nativeTaskStatusPublish: "joko:native-task-status:publish",
  nativeTaskStatusFocusTask: "joko:native-task-status:focus-task",
  nativeTaskStatusFocusGroup: "joko:native-task-status:focus-group",
  nativeTaskStatusPublishGroups: "joko:native-task-status:publish-groups",
  nativeTaskStatusSetVisibleSessions: "joko:native-task-status:visible-sessions:set",
  nativeTaskStatusAction: "joko:native-task-status:action",
  nativeTaskStatusAcknowledgeFocus: "joko:native-task-status:focus:acknowledge",
  nativeTaskStatusCompletionResult: "joko:native-task-status:completion:result",
  keepAwakeGet: "joko:power:keep-awake:get",
  keepAwakeSet: "joko:power:keep-awake:set",
  keepAwakeChanged: "joko:power:keep-awake:changed",
  awayGuardGet: "joko:away-guard:get",
  awayGuardSetEnabled: "joko:away-guard:set-enabled",
  awayGuardSetDelay: "joko:away-guard:set-delay",
  awayGuardSetAppearance: "joko:away-guard:set-appearance",
  awayGuardChooseImage: "joko:away-guard:choose-image",
  awayGuardClearImage: "joko:away-guard:clear-image",
  awayGuardPreview: "joko:away-guard:preview",
  awayGuardShortcutConfigure: "joko:away-guard:shortcut:configure",
  awayGuardChanged: "joko:away-guard:changed",
  loginItemGet: "joko:login-item:get",
  loginItemSet: "joko:login-item:set",
  menuBarGet: "joko:menu-bar:get",
  setupAppearanceReady: "joko:setup-appearance:ready",
  setupAppearanceRequest: "joko:setup-appearance:request",
  setupAppearanceAuthorize: "joko:setup-appearance:authorize",
  setupAppearanceReply: "joko:setup-appearance:reply",
  menuBarSetEnabled: "joko:menu-bar:set-enabled",
  menuBarPublish: "joko:menu-bar:publish",
  menuBarAction: "joko:menu-bar:action",
  menuBarSettingsChanged: "joko:menu-bar:settings-changed",
  providerModelRefreshLifecycle: "joko:provider-models:refresh-lifecycle",
  microphoneGetPermission: "joko:microphone:permission:get",
  microphoneOpenSettings: "joko:microphone:settings:open",
  microphoneRelease: "joko:microphone:release",
  globalVoiceSetShortcut: "joko:global-voice:shortcut:set",
  waylandVoiceStatus: "joko:global-voice:wayland:read",
  waylandVoiceConfigure: "joko:global-voice:wayland:configure",
  waylandVoiceChanged: "joko:global-voice:wayland:changed",
  globalVoiceShortcutCaptureStart: "joko:global-voice:shortcut-capture:start",
  globalVoiceShortcutCaptureStop: "joko:global-voice:shortcut-capture:stop",
  globalVoiceShortcutCaptureKeys: "joko:global-voice:shortcut-capture:keys",
  globalVoiceShortcutRecoveryFailed: "joko:global-voice:shortcut:recovery-failed",
  globalVoiceShortcutRecovered: "joko:global-voice:shortcut:recovered",
  globalVoiceConsumeShortcutRecoveryFailure: "joko:global-voice:shortcut:recovery-failure:consume",
  globalVoiceSetMuteSystemAudio: "joko:global-voice:system-audio:set-muted",
  globalVoiceCommand: "joko:global-voice:command",
  globalVoicePublishStatus: "joko:global-voice:status:publish",
  globalVoiceGetStatus: "joko:global-voice:status:get",
  globalVoiceStatus: "joko:global-voice:status",
  globalVoiceOverlayGetLocale: "joko:global-voice:overlay-locale:get",
  globalVoiceOverlayLocaleChanged: "joko:global-voice:overlay-locale:changed",
  globalVoiceCommit: "joko:global-voice:commit",
  globalVoiceOverlayAction: "joko:global-voice:overlay-action",
  globalVoiceGetAccessibility: "joko:global-voice:accessibility:get",
  globalVoiceOpenAccessibility: "joko:global-voice:accessibility:open",
  globalVoiceGetInputMonitoring: "joko:global-voice:input-monitoring:get",
  globalVoiceOpenInputMonitoring: "joko:global-voice:input-monitoring:open",
  dedicatedHardwareGetState: "joko:hardware-input:state:get",
  dedicatedHardwareSetSettings: "joko:hardware-input:settings:set",
  dedicatedHardwareResetSettings: "joko:hardware-input:settings:reset",
  dedicatedHardwareProbe: "joko:hardware-input:probe",
  dedicatedHardwareRecoverKeymap: "joko:hardware-input:keymap:recover",
  dedicatedHardwareOpenInputSettings: "joko:hardware-input:input-settings:open",
  dedicatedHardwarePublishTasks: "joko:hardware-input:tasks:publish",
  dedicatedHardwareAcknowledgeTaskFocus: "joko:hardware-input:task-focus:acknowledge",
  dedicatedHardwareSetPreview: "joko:hardware-input:preview:set",
  dedicatedHardwareStateChanged: "joko:hardware-input:state:changed",
  dedicatedHardwareAction: "joko:hardware-input:action",
  dedicatedHardwarePreviewInput: "joko:hardware-input:preview:input",
  nativeGamepadCaptureDocument: "joko:native-gamepad:document:capture",
  nativeGamepadGetSnapshot: "joko:native-gamepad:snapshot:get",
  nativeGamepadSetClientState: "joko:native-gamepad:client-state:set",
  nativeGamepadProbe: "joko:native-gamepad:probe",
  nativeGamepadSnapshot: "joko:native-gamepad:snapshot",
  chooseFiles: "joko:files:choose",
  choosePortableSessionFile: "joko:portable-session:choose",
  choosePortableSessionSave: "joko:portable-session:save-choose",
  commitPortableSessionSave: "joko:portable-session:save-commit",
  cancelPortableSessionSave: "joko:portable-session:save-cancel",
  deepLinkTakePending: "joko:deep-link:take-pending",
  deepLinkAcknowledge: "joko:deep-link:acknowledge",
  deepLinkNavigate: "joko:deep-link:navigate",
  taskSharingInvitationTake: "joko:task-sharing:invitation:take",
  taskSharingInvitationAcknowledge: "joko:task-sharing:invitation:acknowledge",
  taskSharingInvitationDeliver: "joko:task-sharing:invitation:deliver",
  saveFile: "joko:files:save",
  saveWorkspaceDirectory: "joko:files:save-workspace-directory",
  cancelWorkspaceDirectoryDownload: "joko:files:save-workspace-directory-cancel",
  copyFile: "joko:files:copy",
  cancelFileCopy: "joko:files:copy-cancel",
  openFile: "joko:files:open",
  roomHtmlOpen: "joko:partner-network:html:open",
  roomHtmlRenew: "joko:partner-network:html:renew",
  roomHtmlClose: "joko:partner-network:html:close",
  cancelFileOpen: "joko:files:open-cancel",
  thumbnailDraftFile: "joko:files:draft-thumbnail",
  openWithCaptureDocument: "joko:files:open-with:document:capture",
  listOpenWithApps: "joko:files:open-with:list",
  retireOpenWithApps: "joko:files:open-with:retire",
  openFileWithApp: "joko:files:open-with:open",
  revealArtifactSource: "joko:files:reveal-artifact-source",
  cancelArtifactSourceReveal: "joko:files:reveal-artifact-source-cancel",
  openWorkspaceFileSource: "joko:files:open-workspace-source",
  cancelWorkspaceFileSource: "joko:files:open-workspace-source-cancel",
  credentialGet: "joko:credential:get",
  credentialSet: "joko:credential:set",
  credentialDelete: "joko:credential:delete",
  discoveryScan: "joko:discovery:scan",
  managedOrchestratorGetConnection: "joko:managed-orchestrator:get-connection",
  managedOrchestratorGetStatus: "joko:managed-orchestrator:get-status",
  managedOrchestratorDatabaseCorrupted: "joko:managed-orchestrator:database-corrupted",
  managedOrchestratorRetry: "joko:managed-orchestrator:retry",
  managedOrchestratorAdoptConnection: "joko:managed-orchestrator:adopt-connection",
  managedOrchestratorCompleteLogout: "joko:managed-orchestrator:complete-logout",
  remoteDesktopGetState: "joko:remote-desktop:get-state",
  remoteDesktopSetAppearance: "joko:remote-desktop:set-appearance",
  remoteDesktopSetEnabled: "joko:remote-desktop:set-enabled",
  remoteDesktopConfigureWindowsSupport: "joko:remote-desktop:configure-windows-support",
  remoteDesktopDisconnect: "joko:remote-desktop:disconnect",
  remoteDesktopGetPermissions: "joko:remote-desktop:get-permissions",
  remoteDesktopShowPermissionGuide: "joko:remote-desktop:show-permission-guide",
  remoteDesktopStateChanged: "joko:remote-desktop:state-changed",
  openExternal: "joko:external:open",
  updateGetStatus: "joko:update:get-status",
  updateStatus: "joko:update:status",
  updateCheck: "joko:update:check",
  updateRelaunch: "joko:update:relaunch",
  updateStartupRelaunch: "joko:update:startup-relaunch",
  updateStartupRetry: "joko:update:startup-retry",
  updateAutoRelaunchSettingsGet: "joko:update:auto-relaunch-settings:get",
  updateAutoRelaunchSettingsSet: "joko:update:auto-relaunch-settings:set",
  updateAutoRelaunchSettingsReset: "joko:update:auto-relaunch-settings:reset",
  updateAutoRelaunchSettingsChanged: "joko:update:auto-relaunch-settings:changed",
  updateChannelSettingsGet: "joko:update:channel-settings:get",
  updateChannelSettingsSet: "joko:update:channel-settings:set",
  updateChannelSettingsReset: "joko:update:channel-settings:reset",
  updateChannelSettingsChanged: "joko:update:channel-settings:changed",
  updateChannelProbeBeta: "joko:update:channel:probe-beta",
  updateChannelRelaunch: "joko:update:channel:relaunch"
} as const satisfies typeof import("./channels.js").DESKTOP_CHANNELS;

const mainDocumentPreloadClaim = createMainDocumentPreloadClaim();
const mcpAppDocumentValue: unknown = ipcRenderer.sendSync("joko:mcp-app:document", mainDocumentPreloadClaim);
const mcpAppDocument = isDesktopDeepLinkOccurrence(mcpAppDocumentValue) ? mcpAppDocumentValue : undefined;
const linkspanDocumentValue: unknown = ipcRenderer.sendSync("joko:linkspan:document", mainDocumentPreloadClaim);
const capturedLinkspan = linkspanDocumentValue !== null && typeof linkspanDocumentValue === "object"
  && "occurrence" in linkspanDocumentValue && "backends" in linkspanDocumentValue ? linkspanDocumentValue : undefined;
const linkspanOccurrence = capturedLinkspan?.occurrence ?? linkspanDocumentValue;
const linkspanDocument = isDesktopDeepLinkOccurrence(linkspanOccurrence) ? linkspanOccurrence : undefined;
const linkspanBackends = Object.freeze((["iroh", "tailcat"] as const).filter(kind =>
  Array.isArray(capturedLinkspan?.backends) && capturedLinkspan.backends.includes(kind)));
const mainDocumentOccurrenceValue: unknown = ipcRenderer.sendSync(
  DESKTOP_CHANNELS.mainDocumentOccurrenceGet,
  mainDocumentPreloadClaim
);
const mainDocumentOccurrence = isDesktopDeepLinkOccurrence(mainDocumentOccurrenceValue)
  ? mainDocumentOccurrenceValue
  : undefined;
const formDocumentValue: unknown = ipcRenderer.sendSync("joko:extension-forms:document", mainDocumentPreloadClaim);
const formDocument = isDesktopDeepLinkOccurrence(formDocumentValue) ? formDocumentValue : undefined;
const openWithDocumentOccurrenceValue: unknown = process.platform === "win32"
  ? ipcRenderer.sendSync(DESKTOP_CHANNELS.openWithCaptureDocument, mainDocumentPreloadClaim)
  : undefined;
const openWithDocumentOccurrence = isDesktopDeepLinkOccurrence(openWithDocumentOccurrenceValue)
  ? openWithDocumentOccurrenceValue
  : undefined;
const nativeGamepadDocumentOccurrenceValue: unknown = process.platform === "darwin"
  || process.platform === "win32" || process.platform === "linux"
  ? ipcRenderer.sendSync(DESKTOP_CHANNELS.nativeGamepadCaptureDocument, mainDocumentPreloadClaim)
  : undefined;
const nativeGamepadDocumentOccurrence = isDesktopDeepLinkOccurrence(nativeGamepadDocumentOccurrenceValue)
  ? nativeGamepadDocumentOccurrenceValue
  : undefined;

function createMainDocumentPreloadClaim(): string {
  if (typeof globalThis.crypto.randomUUID === "function") return globalThis.crypto.randomUUID();
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hexadecimal = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hexadecimal.slice(0, 8)}-${hexadecimal.slice(8, 12)}-${hexadecimal.slice(12, 16)}-${hexadecimal.slice(16, 20)}-${hexadecimal.slice(20)}`;
}
const nativeTaskStatusAvailability: unknown = ipcRenderer.sendSync(DESKTOP_CHANNELS.nativeTaskStatusGetAvailability);
let nativeTaskStatusProjectionRevision = typeof nativeTaskStatusAvailability === "number" && Number.isSafeInteger(nativeTaskStatusAvailability)
  ? nativeTaskStatusAvailability : undefined;
const nativeTaskStatusSupported = nativeTaskStatusProjectionRevision !== undefined;
const nativeTaskStatusProjectionListeners = new Set<(refresh: boolean) => void>();
if (nativeTaskStatusSupported) {
  ipcRenderer.on(DESKTOP_CHANNELS.nativeTaskStatusProjectionRequested, (_event, revision: unknown, refresh: unknown) => {
    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < nativeTaskStatusProjectionRevision!
      || typeof refresh !== "boolean") return;
    nativeTaskStatusProjectionRevision = revision;
    for (const listener of nativeTaskStatusProjectionListeners) listener(refresh);
  });
}
const preferredSystemLocale = readPreferredSystemLocale();
const sessionHistorySupported = mainDocumentOccurrence !== undefined
  && (process.platform === "win32" || process.platform === "linux");
const awayGuardSupported = mainDocumentOccurrence !== undefined && (process.platform === "darwin"
  || (process.platform === "linux" && process.argv.includes("--joko-linux-away-guard")));
const sessionSwipeSupported = mainDocumentOccurrence !== undefined && process.platform === "darwin";
const attentionBadgeSupported = process.platform === "darwin" || process.platform === "win32"
  || process.platform === "linux";
const desktopCapabilities = Object.freeze([
  "app.info",
  ...((process.platform === "win32" && process.arch === "x64" || (process.platform === "darwin" || process.platform === "linux") && (process.arch === "x64" || process.arch === "arm64")) ? ["development.personal" as const] : []),
  "navigation.deepLinks",
  ...(sessionHistorySupported ? ["navigation.sessionHistory" as const] : []),
  ...(sessionSwipeSupported ? ["navigation.sessionSwipe" as const] : []),
  "app.update",
  "appearance.zoom",
  "appearance.wallpaper",
  ...(process.platform === "darwin" ? ["appearance.dockIcon" as const] : []),
  "application.menu",
  "inspector.detach",
  "inspector.tabs",
  ...((process.platform === "win32" || process.platform === "darwin") ? ["files.copy" as const] : []),
  "files.open",
  ...((process.platform === "win32" || process.platform === "darwin") ? ["files.draftThumbnail" as const] : []),
  ...(openWithDocumentOccurrence === undefined ? [] : ["files.openWith" as const]),
  "files.revealSource",
  "files.openWorkspaceSource",
  ...(mainDocumentOccurrence !== undefined && (process.platform === "darwin" || process.platform === "win32") ? ["files.systemWorkspacePreview" as const] : []),
  "files.workspaceDirectoryDownload",
  "hardware.dedicatedInput",
  ...(nativeGamepadDocumentOccurrence === undefined ? [] : ["hardware.nativeGamepad" as const]),
  "layout.reset",
  ...(mainDocumentOccurrence === undefined ? [] : ["layout.inspectorWidth" as const, "layout.inspectorWidthScope" as const]),
  ...((process.platform === "win32" || process.platform === "linux") ? ["window.mainCloseBehavior" as const] : []),
  "microphone.lifecycle",
  "notifications.session",
  "page.search",
  "provider.modelCatalogLifecycle",
  ...(attentionBadgeSupported ? ["attention.badge" as const] : []),
  ...(nativeTaskStatusSupported ? ["native.taskStatus" as const] : []),
  ...(["darwin", "win32", "linux"].includes(process.platform) ? ["native.menuBar" as const] : []),
  "power.keepAwake",
  ...(awayGuardSupported ? ["away.guard" as const] : []),
  ...((process.platform === "win32" || process.platform === "darwin") ? ["window.loginItem" as const] : []),
  "selection.quote.contextMenu",
  "runtime.desktopProcessUsage",
  "runtime.processMonitorWindow",
  "remote.desktopHost",
  ...(mainDocumentOccurrence === undefined ? [] : ["remote.desktopViewer"]),
  ...(mainDocumentOccurrence === undefined ? [] : ["native.localAgents", "native.browserHostReview"]),
  ...(mainDocumentOccurrence !== undefined && (process.platform === "darwin" || process.platform === "win32") ? ["region.capture" as const] : []),
  "session.windows",
  "extension.windows",
  "extension.libraryLocationPicker",
  "projects.directoryPicker",
  "extension.libraryGestures",
  "voice.globalDictation",
  ...((process.platform === "win32" || process.platform === "darwin") ? ["window.activationClick" as const] : [])
] as const);

const themeArgument = process.argv.findLast(arg => arg.startsWith("--joko-window-theme="))?.slice("--joko-window-theme=".length);
const startupTheme = (process.platform === "win32" || process.platform === "darwin") && (themeArgument === "light" || themeArgument === "dark" || themeArgument === "system")
  ? themeArgument : undefined;

const desktopApi = Object.freeze({
  ...(sessionSwipeSupported ? { sessionSwipe: Object.freeze({
    onPhase: (listener: (phase: "begin" | "end" | "cancel") => void): (() => void) => {
      if (typeof listener !== "function") throw new TypeError("Expected a session swipe listener.");
      const receive = (_event: unknown, occurrence: unknown, phase: unknown): void => {
        if (occurrence === mainDocumentOccurrence && (phase === "begin" || phase === "end" || phase === "cancel")) listener(phase);
      };
      ipcRenderer.on(DESKTOP_CHANNELS.sessionHistorySwipe, receive);
      return () => { ipcRenderer.removeListener(DESKTOP_CHANNELS.sessionHistorySwipe, receive); };
    }
  }) } : {}),
  ...(sessionHistorySupported ? { sessionHistory: Object.freeze({
    onNavigate: (listener: (direction: -1 | 1) => void): (() => void) => {
      if (typeof listener !== "function") throw new TypeError("Expected a session history listener.");
      const receive = (_event: unknown, occurrence: unknown, direction: unknown): void => {
        if (occurrence === mainDocumentOccurrence && (direction === -1 || direction === 1)) listener(direction);
      };
      ipcRenderer.on(DESKTOP_CHANNELS.sessionHistoryNavigate, receive);
      return () => { ipcRenderer.removeListener(DESKTOP_CHANNELS.sessionHistoryNavigate, receive); };
    }
  }) } : {}),
  ...(mainDocumentOccurrence !== undefined && (process.platform === "darwin" || process.platform === "win32"
    || process.platform === "linux" && process.argv.includes("--joko-x11-region-capture")) ? { regionCapture: Object.freeze({
    configure: (owner: string | null, accelerator: string | null): Promise<boolean> =>
      ipcRenderer.invoke("joko:region-capture:configure", mainDocumentOccurrence, owner, accelerator).then(parseDesktopBoolean),
    start: (): Promise<void> => ipcRenderer.invoke("joko:region-capture:start", mainDocumentOccurrence).then(() => undefined),
    ...(process.platform === "win32" || process.platform === "darwin" ? {
      startForDraft: (owner: string, draftKey: string): Promise<boolean> =>
        ipcRenderer.invoke("joko:region-capture:compose", mainDocumentOccurrence, owner, draftKey).then(parseDesktopBoolean)
    } : {}),
    onAttachment: (listener: (attachment: { id: string; owner: string; name: string; bytes: Uint8Array; draftKey?: string;
      action: "attach" | "ask" | "translate" | "explain" | "extract"; language: string }) => void): (() => void) => {
      const receive = (_event: unknown, value: unknown): void => {
        const keys = ["documentOccurrence", "owner", "id", "name", "bytes", "action", "language"];
        if (value && typeof value === "object" && Object.hasOwn(value, "draftKey")) keys.push("draftKey");
        if (!exactRecord(value, keys) || value["documentOccurrence"] !== mainDocumentOccurrence
          || Object.hasOwn(value, "draftKey") && (value["action"] !== "attach" || typeof value["draftKey"] !== "string" || !value["draftKey"] || value["draftKey"].length > 256)
          || typeof value["owner"] !== "string" || typeof value["id"] !== "string" || typeof value["name"] !== "string"
          || (value["action"] !== "attach" && value["action"] !== "ask" && value["action"] !== "translate" && value["action"] !== "explain" && value["action"] !== "extract")
          || typeof value["language"] !== "string" || (value["action"] === "translate" ? !/^(?:[a-z]{2}|zh-(?:CN|TW)|pt-(?:PT|BR))$/u.test(value["language"]) : value["language"] !== "")
          || !(value["bytes"] instanceof Uint8Array) || value["bytes"].byteLength < 33 || value["bytes"].byteLength > 24 * 1024 * 1024) return;
        listener({ id: value["id"], owner: value["owner"], name: value["name"], bytes: value["bytes"], action: value["action"], language: value["language"],
          ...(typeof value["draftKey"] === "string" && { draftKey: value["draftKey"] }) });
      };
      ipcRenderer.on("joko:region-capture:attachment", receive);
      return () => { ipcRenderer.removeListener("joko:region-capture:attachment", receive); };
    }
  }) } : {}),
  ...(awayGuardSupported ? { awayGuard: Object.freeze({
    get: (): Promise<{
      readonly available: boolean;
      readonly enabled: boolean;
      readonly appearance: "default" | "black" | "custom";
      readonly customImageDataUrl?: string;
      readonly delaySeconds: 30 | 60 | 120 | 300 | null;
      readonly permission: "granted" | "missing" | "unknown";
      readonly permissionAppPath?: string;
      readonly backgroundFailure?: "permission" | "unavailable";
    }> => ipcRenderer.invoke(DESKTOP_CHANNELS.awayGuardGet, mainDocumentOccurrence),
    setEnabled: (enabled: boolean) => ipcRenderer.invoke(DESKTOP_CHANNELS.awayGuardSetEnabled, mainDocumentOccurrence, enabled),
    setDelay: (delaySeconds: 30 | 60 | 120 | 300 | null) => ipcRenderer.invoke(DESKTOP_CHANNELS.awayGuardSetDelay, mainDocumentOccurrence, delaySeconds),
    ...(process.platform === "darwin" ? {
      setAppearance: (appearance: "default" | "black" | "custom") => ipcRenderer.invoke(DESKTOP_CHANNELS.awayGuardSetAppearance, mainDocumentOccurrence, appearance),
      chooseImage: () => ipcRenderer.invoke(DESKTOP_CHANNELS.awayGuardChooseImage, mainDocumentOccurrence),
      clearImage: () => ipcRenderer.invoke(DESKTOP_CHANNELS.awayGuardClearImage, mainDocumentOccurrence),
      preview: (): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: "permission" | "unavailable" | "checkFailed" }> =>
        ipcRenderer.invoke(DESKTOP_CHANNELS.awayGuardPreview),
      configureShortcut: (accelerator: string | null): Promise<boolean> =>
        ipcRenderer.invoke(DESKTOP_CHANNELS.awayGuardShortcutConfigure, mainDocumentOccurrence, accelerator).then(parseDesktopBoolean),
    } : {}),
    onChanged: (listener: (state: {
      readonly available: boolean;
      readonly enabled: boolean;
      readonly appearance: "default" | "black" | "custom";
      readonly customImageDataUrl?: string;
      readonly delaySeconds: 30 | 60 | 120 | 300 | null;
      readonly permission: "granted" | "missing" | "unknown";
      readonly permissionAppPath?: string;
      readonly backgroundFailure?: "permission" | "unavailable";
    }) => void): (() => void) => {
      if (typeof listener !== "function") throw new TypeError("Expected an Away Guard state listener.");
      const receive = (_event: unknown, value: unknown): void => {
        if (typeof value === "object" && value !== null && !Array.isArray(value)) {
          listener(value as Parameters<typeof listener>[0]);
        }
      };
      ipcRenderer.on(DESKTOP_CHANNELS.awayGuardChanged, receive);
      return () => { ipcRenderer.removeListener(DESKTOP_CHANNELS.awayGuardChanged, receive); };
    }
  }) } : {}),
  ...(formDocument === undefined ? {} : { extensionForms: Object.freeze({
    watch: (serverId: string, nonce: string, receive: (bytes: Uint8Array) => void): Promise<void> => {
      const listen = (_event: Electron.IpcRendererEvent, document: unknown, id: unknown, bytes: unknown) => {
        if (document === formDocument && id === nonce && bytes instanceof Uint8Array && bytes.byteLength <= 4 * 1024 * 1024) receive(bytes);
      };
      ipcRenderer.on("joko:extension-forms:event", listen);
      return ipcRenderer.invoke("joko:extension-forms:watch", formDocument, serverId, nonce)
        .finally(() => ipcRenderer.removeListener("joko:extension-forms:event", listen));
    },
    close: (nonce: string): Promise<void> => ipcRenderer.invoke("joko:extension-forms:close", formDocument, nonce),
    answer: (nonce: string, bytes: Uint8Array): Promise<boolean> => ipcRenderer.invoke("joko:extension-forms:answer", formDocument, nonce, bytes)
  }) }),
  ...(mainDocumentOccurrence === undefined ? {} : {
    reviewBrowserHost: (serverId: string, reviewId: string): Promise<void> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.reviewBrowserHost, mainDocumentOccurrence, serverId, reviewId)
  }),
  ...(mainDocumentOccurrence === undefined ? {} : { localAgents: Object.freeze({
    list: (): Promise<{ readonly origin: string; readonly applications: ListDesktopLocalAgentsResponse }> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.localAgentsList, mainDocumentOccurrence),
    review: async (requestId: string, present: (request: import("@joko/contracts").DesktopLocalAgentAccessRequest,
      origin: string) => Promise<Pick<import("@joko/contracts").DecideDesktopLocalAgentAccessRequest,
        "decision" | "createVisibleSessions"> | undefined>): Promise<void> => {
      let answered = false;
      const listen = (_event: IpcRendererEvent, document: string, nonce: string,
        request: import("@joko/contracts").DesktopLocalAgentAccessRequest, origin: string) => {
        if (answered || document !== mainDocumentOccurrence || request.requestId !== requestId) return;
        answered = true;
        void Promise.resolve().then(() => present(request, origin)).catch(() => undefined).then(choice =>
          ipcRenderer.invoke(DESKTOP_CHANNELS.localAgentsAnswer, mainDocumentOccurrence, nonce,
            choice && { decision: choice.decision, createVisibleSessions: choice.createVisibleSessions })).catch(() => undefined);
      };
      ipcRenderer.on(DESKTOP_CHANNELS.localAgentsPrompt, listen);
      try { await ipcRenderer.invoke(DESKTOP_CHANNELS.localAgentsReview, mainDocumentOccurrence, requestId); }
      finally { ipcRenderer.removeListener(DESKTOP_CHANNELS.localAgentsPrompt, listen); }
    },
    setVisibleSessions: (grantId: string, enabled: boolean): Promise<void> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.localAgentsSetVisibleSessions, mainDocumentOccurrence, grantId, enabled),
    revoke: (grantId: string): Promise<void> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.localAgentsRevoke, mainDocumentOccurrence, grantId)
  }) }),
  ...(mainDocumentOccurrence === undefined ? {} : { codeHostLogin: Object.freeze({
    status: (scope: DesktopCodeHostLoginScope): Promise<DesktopCodeHostLoginState> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.codeHostLoginStatus, mainDocumentOccurrence, scope),
    start: (scope: DesktopCodeHostLoginScope): Promise<DesktopCodeHostLoginState> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.codeHostLoginStart, mainDocumentOccurrence, scope),
    cancel: (scope: DesktopCodeHostLoginScope): Promise<void> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.codeHostLoginCancel, mainDocumentOccurrence, scope).then(() => undefined)
  }) }),
  ...(mainDocumentOccurrence === undefined ? {} : { voiceConversation: Object.freeze({
    control: (serverId: string, bytes: Uint8Array): Promise<Uint8Array> => {
      if (typeof serverId !== "string" || !(bytes instanceof Uint8Array) || bytes.byteLength > 128 * 1024) return Promise.reject(new Error("Invalid voice request."));
      return ipcRenderer.invoke("joko:voice-conversation:control", mainDocumentOccurrence, serverId, new Uint8Array(bytes)).then((result: unknown) => {
        if (!(result instanceof Uint8Array) || result.byteLength > 8 * 1024 * 1024) throw new Error("Invalid voice reply."); return new Uint8Array(result);
      });
    }
  }) }),
  ...(mainDocumentOccurrence === undefined ? {} : { providerSharing: Object.freeze({
    exportRoster: (profileId: string, serverId: string, requestId: string, shareId: string): Promise<boolean> => {
      if (typeof profileId !== "string" || typeof serverId !== "string" || !isNativeFileActionRequestId(requestId)
        || typeof shareId !== "string" || !shareId.trim() || shareId.length > 256) return Promise.reject(new Error("Invalid roster export request."));
      return ipcRenderer.invoke("joko:provider-sharing:export-roster", mainDocumentOccurrence, profileId, serverId, requestId, shareId)
        .then((saved: unknown) => {
          if (typeof saved !== "boolean") throw new Error("Invalid roster export receipt.");
          return saved;
        });
    },
    cancelRoster: (requestId: string): Promise<void> => {
      if (!isNativeFileActionRequestId(requestId)) return Promise.reject(new Error("Invalid roster export request."));
      return ipcRenderer.invoke("joko:provider-sharing:cancel-roster", mainDocumentOccurrence, requestId).then(() => undefined);
    },
    receivedNotes: (profileId: string, serverId: string, bytes: Uint8Array): Promise<Uint8Array> => {
      if (typeof profileId !== "string" || typeof serverId !== "string" || !(bytes instanceof Uint8Array) || bytes.byteLength > 4096) {
        return Promise.reject(new Error("Invalid local note request."));
      }
      return ipcRenderer.invoke("joko:provider-sharing:received-notes", mainDocumentOccurrence, profileId, serverId, new Uint8Array(bytes)).then((result: unknown) => {
        if (!(result instanceof Uint8Array) || result.byteLength > 16 * 1024 * 1024) throw new Error("Invalid local note reply.");
        return new Uint8Array(result);
      });
    }
  }) }),
  ...(mainDocumentOccurrence === undefined ? {} : { productFeedback: Object.freeze({
    manage: (serverId: string, bytes: Uint8Array): Promise<Uint8Array> => {
      if (typeof serverId !== "string" || !(bytes instanceof Uint8Array) || bytes.byteLength > 256 * 1024) return Promise.reject(new Error("Invalid feedback request."));
      return ipcRenderer.invoke("joko:product-feedback:manage", mainDocumentOccurrence, serverId, new Uint8Array(bytes)).then((result: unknown) => {
        if (!(result instanceof Uint8Array) || result.byteLength > 256 * 1024) throw new Error("Invalid feedback reply.");
        return new Uint8Array(result);
      });
    }
  }) }),
  ...(mainDocumentOccurrence === undefined ? {} : { prepareDeviceSshIdentity: (bytes: Uint8Array): Promise<Uint8Array> => {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength > 4_096) return Promise.reject(new Error("Invalid SSH identity request."));
    return ipcRenderer.invoke("joko:device-ssh:identity", mainDocumentOccurrence, new Uint8Array(bytes)).then((result: unknown) => {
      if (!(result instanceof Uint8Array) || result.byteLength > 4_096) throw new Error("Invalid SSH identity response.");
      return new Uint8Array(result);
    });
  } }),
  ...(mainDocumentOccurrence === undefined ? {} : { deviceSshAccess: (bytes?: Uint8Array): Promise<Uint8Array> => {
    if (bytes !== undefined && (!(bytes instanceof Uint8Array) || bytes.byteLength > 4_096)) return Promise.reject(new Error("Invalid SSH access request."));
    return ipcRenderer.invoke("joko:device-ssh:access", mainDocumentOccurrence, bytes === undefined ? undefined : new Uint8Array(bytes)).then((result: unknown) => {
      if (!(result instanceof Uint8Array) || result.byteLength > 64 * 1024) throw new Error("Invalid SSH access response.");
      return new Uint8Array(result);
    });
  } }),
  ...(mainDocumentOccurrence === undefined ? {} : { deviceTerminalSettings: (bytes?: Uint8Array): Promise<Uint8Array> => {
    if (bytes !== undefined && (!(bytes instanceof Uint8Array) || bytes.byteLength > 1_024)) return Promise.reject(new Error("Invalid device terminal request."));
    return ipcRenderer.invoke("joko:device-terminal:settings", mainDocumentOccurrence, bytes === undefined ? undefined : new Uint8Array(bytes)).then((result: unknown) => {
      if (!(result instanceof Uint8Array) || result.byteLength > 1_024) throw new Error("Invalid device terminal response.");
      return new Uint8Array(result);
    });
  } }),
  ...(linkspanDocument === undefined ? {} : { linkspan: Object.freeze({
    backends: linkspanBackends,
    request: (kind: "iroh" | "tailcat" | "http-connect", message: StreamBridgeRequest): Promise<unknown> => {
      if ((kind !== "iroh" && kind !== "tailcat" && kind !== "http-connect") || !message || typeof message !== "object" ||
          !/^[a-f0-9]{32}$/u.test(message.streamId) ||
          !["identity", "connect", "read", "write", "close", "abort"].includes(message.method)) {
        return Promise.reject(new TypeError("Invalid local carrier request."));
      }
      if (message.method === "write" && (!Array.isArray(message.args) || message.args.length > 128 * 1024)) {
        return Promise.reject(new TypeError("Invalid local carrier buffer."));
      }
      return ipcRenderer.invoke("joko:linkspan:request", linkspanDocument, kind, message);
    }
  }) }),
  ...(mainDocumentOccurrence === undefined ? {} : { extensionOAuth: Object.freeze({
    authorize: (owner: { readonly profileId: string; readonly serverId: string; readonly origin: string; readonly endpointPublicKey?: string }, bytes: Uint8Array): Promise<Uint8Array> => {
      if (!(bytes instanceof Uint8Array) || bytes.byteLength > 2_048) return Promise.reject(new Error("Invalid plugin authorization request."));
      return ipcRenderer.invoke("joko:extension-oauth:authorize", mainDocumentOccurrence, owner, new Uint8Array(bytes)).then((result: unknown) => {
        if (!(result instanceof Uint8Array) || result.byteLength > 96 * 1024) throw new Error("Invalid plugin authorization response."); return new Uint8Array(result);
      });
    },
    cancel: (owner: { readonly profileId: string; readonly serverId: string; readonly origin: string; readonly endpointPublicKey?: string }, flowId: string): Promise<void> =>
      ipcRenderer.invoke("joko:extension-oauth:cancel", mainDocumentOccurrence, owner, flowId).then(() => undefined)
  }) }),
  ...(mcpAppDocument === undefined ? {} : { mcpApps: Object.freeze({
    operate: (owner: { readonly profileId: string; readonly serverId: string; readonly origin: string; readonly endpointPublicKey?: string }, bytes: Uint8Array): Promise<Uint8Array> => {
      if (!(bytes instanceof Uint8Array) || bytes.byteLength > 96 * 1024) return Promise.reject(new Error("Invalid application request."));
      return ipcRenderer.invoke("joko:mcp-app:operate", mcpAppDocument, owner, new Uint8Array(bytes)).then((result: unknown) => {
        if (!(result instanceof Uint8Array) || result.byteLength > 96 * 1024) throw new Error("Invalid application response.");
        return new Uint8Array(result);
      });
    }
  }) }),
  platform: process.platform,
  preferredSystemLocale,
  capabilities: desktopCapabilities,
  ...(mainDocumentOccurrence === undefined ? {} : { setupAppearance: Object.freeze<DesktopAppearanceBridge>({
    ready: id => ipcRenderer.invoke(DESKTOP_CHANNELS.setupAppearanceReady, mainDocumentOccurrence, id).then(() => undefined),
    onRequest: receive => {
      const wrapped = (_event: unknown, packet: unknown) => {
        if (!exactRecord(packet, ["occurrence", "request"]) || packet.occurrence !== mainDocumentOccurrence) return;
        const request = packet.request as Record<string, unknown> | null;
        if (!request || typeof request !== "object") return;
        const keys = ["kind", "requestId", "clientStoreId", "expiresAt"];
        if (!["read", "apply", "readPreferences", "applyPreferences"].includes(String(request.kind))) return;
        const applying = request.kind === "apply" || request.kind === "applyPreferences";
        if (applying) keys.push("operationKey", "bodyHash", "values");
        if (!exactRecord(request, keys) || typeof request.requestId !== "string" || typeof request.clientStoreId !== "string"
          || request.requestId.length !== 36 || request.clientStoreId.length !== 36 || typeof request.expiresAt !== "number" || request.expiresAt <= Date.now()) return;
        if (applying && (typeof request.operationKey !== "string" || !/^[0-9a-f]{64}$/.test(request.operationKey)
          || typeof request.bodyHash !== "string" || !/^[0-9a-f]{64}$/.test(request.bodyHash) || !request.values || typeof request.values !== "object"
          || Array.isArray(request.values))) return;
        if (request.kind === "apply" && Object.entries(request.values as object).some(([field, value]) => !["uiFamily", "codeFamily", "terminalFamily",
          "uiSize", "codeSize", "terminalSize", "windowZoom"].includes(field) || !(typeof value === "number" || typeof value === "string" && value.length <= 256))) return;
        if (request.kind === "applyPreferences" && Object.entries(request.values as object).some(([field, value]) => {
          if (field === "appShortcuts") return !validSetupShortcuts(value);
          if (field === "theme") return !["system", "dark", "light"].includes(value);
          if (field === "locale") return !["system", "en", "zh-CN"].includes(value);
          if (field === "composerSendShortcut") return !["enter", "smart", "modifier-enter"].includes(value);
          if (field === "composerFollowUpBehavior") return !["queue", "steer"].includes(value);
          if (field === "webLinkOpenPreference") return !["sidebar", "external"].includes(value);
          return !["sessionNotificationsEnabled", "streamFadeEnabled", "messageNavRailEnabled"].includes(field) || typeof value !== "boolean";
        })) return;
        receive(request as unknown as DesktopAppearanceRequest);
      };
      ipcRenderer.on(DESKTOP_CHANNELS.setupAppearanceRequest, wrapped);
      return () => { ipcRenderer.removeListener(DESKTOP_CHANNELS.setupAppearanceRequest, wrapped); };
    },
    authorize: id => ipcRenderer.sendSync(DESKTOP_CHANNELS.setupAppearanceAuthorize, mainDocumentOccurrence, id) === true,
    reply: (id, value) => ipcRenderer.invoke(DESKTOP_CHANNELS.setupAppearanceReply, mainDocumentOccurrence, id, value).then(() => undefined)
  }) }),
  menuBar: Object.freeze({
    get: (): Promise<MenubarState> => ipcRenderer.invoke(DESKTOP_CHANNELS.menuBarGet).then(nativeTaskStatusContract.parseMenubarState),
    setEnabled: (enabled: boolean): Promise<MenubarState> => {
      if (typeof enabled !== "boolean") return Promise.reject(new TypeError("Invalid menu bar toggle."));
      return ipcRenderer.invoke(DESKTOP_CHANNELS.menuBarSetEnabled, enabled).then(nativeTaskStatusContract.parseMenubarState);
    },
    publish: (snapshot: DesktopMenubarSnapshot): Promise<void> => {
      if (!mainDocumentOccurrence) return Promise.reject(new Error("The main document is unavailable."));
      const parsed = nativeTaskStatusContract.parseMenubarSnapshot(snapshot);
      return ipcRenderer.invoke(DESKTOP_CHANNELS.menuBarPublish, mainDocumentOccurrence, parsed).then(() => undefined);
    },
    onAction: (listener: (action: DesktopMenubarAction) => void): (() => void) => {
      const wrapped = (_event: IpcRendererEvent, value: unknown): void => {
        let parsed: DesktopMenubarAction;
        try { parsed = nativeTaskStatusContract.parseMenubarAction(value); } catch { return; }
        listener(parsed);
      };
      ipcRenderer.on(DESKTOP_CHANNELS.menuBarAction, wrapped);
      return () => ipcRenderer.removeListener(DESKTOP_CHANNELS.menuBarAction, wrapped);
    },
    onSettings: (listener: (settings: MenubarSettings) => void): (() => void) => {
      const wrapped = (_event: IpcRendererEvent, value: unknown): void => {
        let parsed: MenubarSettings;
        try { parsed = nativeTaskStatusContract.parseMenubarSettings(value); } catch { return; }
        listener(parsed);
      };
      ipcRenderer.on(DESKTOP_CHANNELS.menuBarSettingsChanged, wrapped);
      return () => ipcRenderer.removeListener(DESKTOP_CHANNELS.menuBarSettingsChanged, wrapped);
    }
  }),
  ...(mainDocumentOccurrence === undefined ? {} : { inputHandoff: Object.freeze({
    bringToFront: (requestId: string, revision: number, digest: string): Promise<boolean> =>
      ipcRenderer.invoke("joko:input-handoff:bring-to-front", mainDocumentOccurrence, requestId, revision, digest)
  }) }),
  ...(mainDocumentOccurrence === undefined ? {} : { remoteDesktopViewer: Object.freeze({
    bind: (owner: DesktopRemoteDesktopViewerOwner): Promise<void> =>
      ipcRenderer.invoke("joko:remote-desktop-viewer:bind", mainDocumentOccurrence, owner),
    retire: (owner: DesktopRemoteDesktopViewerOwner): Promise<void> =>
      ipcRenderer.invoke("joko:remote-desktop-viewer:retire", mainDocumentOccurrence, owner),
    open: (owner: DesktopRemoteDesktopViewerOwner, target: import("@joko/contracts").DesktopRemoteDesktopViewerTarget): Promise<{ readonly focusedExisting: boolean }> =>
      ipcRenderer.invoke("joko:remote-desktop-viewer:open", mainDocumentOccurrence, owner, target)
  }) }),
  appInfo: Object.freeze({
    get: (): Promise<DesktopAppInfo> => ipcRenderer.invoke(DESKTOP_CHANNELS.appGetInfo)
  }),
  window: Object.freeze({
    ...(startupTheme === undefined ? {} : { startupTheme, mirrorTheme: (theme: "light" | "dark" | "system"): Promise<void> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.windowMirrorTheme, theme) }),
    minimize: (): Promise<void> => ipcRenderer.invoke(DESKTOP_CHANNELS.windowMinimize),
    pluginVisibility: (command: { visible?: boolean; windowControls?: boolean }): Promise<boolean> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.windowPluginVisibility, command),
    toggleMaximize: (): Promise<boolean> => ipcRenderer.invoke(DESKTOP_CHANNELS.windowToggleMaximize),
    toggleFullscreen: (): Promise<boolean> => ipcRenderer.invoke(DESKTOP_CHANNELS.windowToggleFullscreen),
    setZoomFactor: (zoomFactor: number): Promise<void> => ipcRenderer.invoke(DESKTOP_CHANNELS.windowSetZoomFactor, zoomFactor),
    close: (): Promise<void> => ipcRenderer.invoke(DESKTOP_CHANNELS.windowClose)
  }),
  sessionWindows: Object.freeze({
    open: (request: DesktopSessionWindowOpenRequest): Promise<DesktopSessionWindowOpenResult> => {
      if (!isDesktopSessionWindowOpenRequest(request)) return Promise.reject(new TypeError("Task window owner is invalid."));
      return ipcRenderer.invoke(DESKTOP_CHANNELS.sessionWindowOpen, {
        profileId: request.profileId,
        sessionId: request.sessionId,
        ...(request.messageEventId ? { messageEventId: request.messageEventId } : {}),
        ...(request.messageId ? { messageId: request.messageId } : {})
      }).then(parseDesktopSessionWindowOpenResult);
    },
    getOwner: (): Promise<DesktopSessionWindowContext> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.sessionWindowGetOwner).then(parseDesktopSessionWindowContext),
    openPartner: (owner: DesktopPartnerWindowOwner): Promise<DesktopSessionWindowOpenResult> => {
      if (!isDesktopPartnerWindowOwner(owner)) return Promise.reject(new TypeError("Partner window owner is invalid."));
      return ipcRenderer.invoke(DESKTOP_CHANNELS.partnerWindowOpen, {
        kind: owner.kind, profileId: owner.profileId, serverId: owner.serverId, conversationId: owner.conversationId,
        ...(owner.messageLink === undefined ? {} : { messageLink: owner.messageLink })
      }).then(parseDesktopSessionWindowOpenResult);
    },
    onPartnerMessage: (listener: () => void): (() => void) => {
      if (typeof listener !== "function") throw new TypeError("Partner window listener must be a function.");
      const wake = () => listener();
      ipcRenderer.on(DESKTOP_CHANNELS.partnerWindowMessage, wake);
      return () => { ipcRenderer.removeListener(DESKTOP_CHANNELS.partnerWindowMessage, wake); };
    },
    getPartnerOwner: (): Promise<DesktopPartnerWindowOwner> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.partnerWindowGetOwner).then((owner: unknown) => {
        if (!isDesktopPartnerWindowOwner(owner)) throw new TypeError("Partner window owner is invalid.");
        return owner;
      }),
    beginDragPreview: (request: DesktopSessionDragPreviewRequest): Promise<boolean> => {
      if (!isDesktopSessionDragPreviewRequest(request)) {
        return Promise.reject(new TypeError("Task drag preview request is invalid."));
      }
      const payload: DesktopSessionDragPreviewRequest = "partnerWindow" in request
        ? {
            gestureId: request.gestureId,
            label: request.label,
            hint: request.hint,
            palette: request.palette,
            partnerWindow: request.partnerWindow
          }
        : {
            gestureId: request.gestureId,
            label: request.label,
            hint: request.hint,
            palette: request.palette,
            profileId: request.profileId,
            sessionId: request.sessionId,
            ...(request.messageEventId ? { messageEventId: request.messageEventId } : {}),
            ...(request.messageId ? { messageId: request.messageId } : {})
          };
      return ipcRenderer.invoke(DESKTOP_CHANNELS.sessionDragPreviewBegin, payload).then(parseDesktopBoolean);
    },
    endDragPreview: (gestureId: string): Promise<boolean> => {
      if (!isDesktopSessionDragGestureId(gestureId)) {
        return Promise.reject(new TypeError("Task drag gesture identity is invalid."));
      }
      return ipcRenderer.invoke(DESKTOP_CHANNELS.sessionDragPreviewEnd, gestureId).then(parseDesktopBoolean);
    },
    openIfDroppedOutside: (gestureId: string): Promise<DesktopSessionWindowDropResult> => {
      if (!isDesktopSessionDragGestureId(gestureId)) {
        return Promise.reject(new TypeError("Task drag gesture identity is invalid."));
      }
      return ipcRenderer.invoke(DESKTOP_CHANNELS.sessionWindowOpenIfDroppedOutside, gestureId)
        .then(parseDesktopSessionWindowDropResult);
    }
  }),
  extensionWindows: Object.freeze({
    open: (owner: DesktopExtensionWindowOwner): Promise<DesktopExtensionWindowOpenResult> => {
      if (!isDesktopExtensionWindowOwner(owner)) return Promise.reject(new TypeError("Extension window owner is invalid."));
      return ipcRenderer.invoke(DESKTOP_CHANNELS.extensionWindowOpen, owner)
        .then(parseDesktopExtensionWindowOpenResult);
    }
  }),
  extensionLibraries: Object.freeze({
    pickLocation: (): Promise<DesktopExtensionLibraryLocationSelection> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.extensionLibraryPickLocation)
        .then(parseDesktopExtensionLibraryLocationSelection),
    reveal: (request: DesktopExtensionLibraryRevealRequest): Promise<boolean> => {
      if (!isDesktopExtensionLibraryRevealRequest(request)) return Promise.reject(new TypeError("Extension Library reveal request is invalid."));
      return ipcRenderer.invoke(DESKTOP_CHANNELS.extensionLibraryReveal, request).then(parseDesktopBoolean);
    },
    beginSave: (request: DesktopExtensionLibraryBeginSaveRequest): Promise<DesktopExtensionLibrarySaveSelection> => {
      if (!isDesktopExtensionLibraryBeginSaveRequest(request)) return Promise.reject(new TypeError("Extension Library save request is invalid."));
      return ipcRenderer.invoke(DESKTOP_CHANNELS.extensionLibraryBeginSave, request)
        .then(parseDesktopExtensionLibrarySaveSelection);
    },
    commitSave: (request: DesktopExtensionLibraryCommitSaveRequest, source: DesktopExtensionLibrarySaveSource): Promise<number> => {
      if (!isDesktopExtensionLibraryCommitSaveRequest(request)) return Promise.reject(new TypeError("Extension Library save commit is invalid."));
      if (typeof source?.read !== "function" || typeof source?.verify !== "function") return Promise.reject(new TypeError("Extension Library save source is invalid."));
      return commitExtensionLibrarySave(request, source);
    },
    cancelSave: (ticketId: string): Promise<void> => {
      if (!EXTENSION_LIBRARY_SAVE_TICKET.test(ticketId)) return Promise.reject(new TypeError("Extension Library save ticket is invalid."));
      return ipcRenderer.invoke(DESKTOP_CHANNELS.extensionLibraryCancelSave, ticketId).then(() => undefined);
    },
    clipboardWrite: (request: DesktopExtensionLibraryClipboardRequest): Promise<number> => {
      if (!isDesktopExtensionLibraryClipboardRequest(request)) return Promise.reject(new TypeError("Extension Library clipboard request is invalid."));
      return ipcRenderer.invoke(DESKTOP_CHANNELS.extensionLibraryClipboardWrite, {
        extensionId: request.extensionId,
        bytes: new Uint8Array(request.bytes)
      }).then((value: unknown) => {
        if (value === "RATE_LIMITED") return Promise.reject({ code: value });
        return parseExtensionLibraryByteCount(value);
      });
    }
  }),
  projects: Object.freeze({
    pickDirectory: (request: DesktopProjectDirectoryRequest): Promise<DesktopProjectDirectorySelection> => {
      if (!isProjectDirectoryRequest(request)) return Promise.reject(new TypeError("Project directory request is invalid."));
      return ipcRenderer.invoke(DESKTOP_CHANNELS.projectPickDirectory, request)
        .then(parseDesktopProjectDirectorySelection);
    }
  }),
  runtimeProcessMonitor: Object.freeze({
    sampleDesktop: (): Promise<DesktopRuntimeProcessSample> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.runtimeProcessMonitorSampleDesktop).then(parseDesktopRuntimeProcessSample),
    open: (owner: DesktopRuntimeProcessMonitorOwner): Promise<DesktopRuntimeProcessMonitorOpenResult> => {
      const parsed = parseDesktopRuntimeProcessMonitorOwner(owner);
      return ipcRenderer.invoke(DESKTOP_CHANNELS.runtimeProcessMonitorOpen, parsed)
        .then(parseDesktopRuntimeProcessMonitorOpenResult);
    },
    onRequest: (listener: (request: DesktopRuntimeProcessMonitorRequest) => void): (() => void) => {
      if (typeof listener !== "function") throw new TypeError("Runtime process monitor request listener is invalid.");
      const wrapped = (_event: IpcRendererEvent, value: unknown): void => {
        try { listener(parseDesktopRuntimeProcessMonitorRequest(value)); } catch { /* Main remains authoritative. */ }
      };
      ipcRenderer.on(DESKTOP_CHANNELS.runtimeProcessMonitorRequest, wrapped);
      return () => ipcRenderer.removeListener(DESKTOP_CHANNELS.runtimeProcessMonitorRequest, wrapped);
    },
    respond: (response: DesktopRuntimeProcessMonitorResponse): Promise<void> => {
      const parsed = parseDesktopRuntimeProcessMonitorResponse(response);
      return ipcRenderer.invoke(DESKTOP_CHANNELS.runtimeProcessMonitorRespond, parsed).then(() => undefined);
    },
    retire: (owner: DesktopRuntimeProcessMonitorOwner): Promise<void> => {
      const parsed = parseDesktopRuntimeProcessMonitorOwner(owner);
      return ipcRenderer.invoke(DESKTOP_CHANNELS.runtimeProcessMonitorRetire, parsed).then(() => undefined);
    }
  }),
  layout: Object.freeze({
    ...(mainDocumentOccurrence === undefined ? {} : {
      setInspectorWidth: async (cssPixels: number, scope?: "default" | "partner" | "group"): Promise<void> => {
        if (!Number.isSafeInteger(cssPixels) || cssPixels < 0 || cssPixels > 2_048) throw new TypeError("Invalid right Inspector width.");
        if (scope !== undefined && scope !== "default" && scope !== "partner" && scope !== "group") throw new TypeError("Invalid right Inspector scope.");
        await ipcRenderer.invoke(DESKTOP_CHANNELS.layoutInspectorWidth, mainDocumentOccurrence, cssPixels, ...(scope === undefined ? [] : [scope]));
      }
    }),
    reset: (): Promise<void> => ipcRenderer.invoke(DESKTOP_CHANNELS.layoutReset),
    onReset: (listener: () => void): (() => void) => {
      if (typeof listener !== "function") throw new TypeError("Layout reset listener must be a function.");
      const wrapped = (): void => listener();
      ipcRenderer.on(DESKTOP_CHANNELS.layoutResetBroadcast, wrapped);
      return () => ipcRenderer.removeListener(DESKTOP_CHANNELS.layoutResetBroadcast, wrapped);
    }
  }),
  wallpaper: Object.freeze({
    get: (): Promise<DesktopWallpaperSettings> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.wallpaperGet).then(parseDesktopWallpaperSettings),
    set: (change: DesktopWallpaperSettingsChange): Promise<DesktopWallpaperSettings> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.wallpaperSet, parseDesktopWallpaperSettingsChange(change)).then(parseDesktopWallpaperSettings),
    playlist: (expectedRevision: number, action: import("@joko/contracts").WallpaperPlaylistAction): Promise<DesktopWallpaperImportResult> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.wallpaperPlaylist, requireDesktopWallpaperRevision(expectedRevision),
        wallpaperContract.parseWallpaperPlaylistAction(action)).then(parseDesktopWallpaperImportResult),
    import: (expectedRevision: number): Promise<DesktopWallpaperImportResult> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.wallpaperImport, requireDesktopWallpaperRevision(expectedRevision)).then(parseDesktopWallpaperImportResult),
    remove: (expectedRevision: number): Promise<DesktopWallpaperSettings> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.wallpaperRemove, requireDesktopWallpaperRevision(expectedRevision)).then(parseDesktopWallpaperSettings),
    reset: (expectedRevision: number): Promise<DesktopWallpaperSettings> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.wallpaperReset, requireDesktopWallpaperRevision(expectedRevision)).then(parseDesktopWallpaperSettings),
    onChanged: (listener: (settings: DesktopWallpaperSettings) => void): (() => void) => {
      if (typeof listener !== "function") throw new TypeError("Wallpaper listener must be a function.");
      const wrapped = (_event: IpcRendererEvent, value: unknown): void => {
        try { listener(parseDesktopWallpaperSettings(value)); }
        catch { /* Only a valid confirmed projection may update this Document. */ }
      };
      ipcRenderer.on(DESKTOP_CHANNELS.wallpaperChanged, wrapped);
      return () => ipcRenderer.removeListener(DESKTOP_CHANNELS.wallpaperChanged, wrapped);
    }
  }),
  mainWindowClose: Object.freeze({
    get: (): Promise<DesktopMainWindowCloseSettings> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.mainWindowCloseSettingsGet).then(parseDesktopMainWindowCloseSettings),
    set: (change: DesktopMainWindowCloseSettingsChange): Promise<DesktopMainWindowCloseSettings> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.mainWindowCloseSettingsSet, change).then(parseDesktopMainWindowCloseSettings),
    onChanged: (listener: (settings: DesktopMainWindowCloseSettings) => void): (() => void) => {
      if (typeof listener !== "function") throw new TypeError("Main-window close settings listener must be a function.");
      const wrapped = (_event: IpcRendererEvent, value: unknown): void => {
        try { listener(parseDesktopMainWindowCloseSettings(value)); }
        catch { /* A malformed observer message cannot change the current setting. */ }
      };
      ipcRenderer.on(DESKTOP_CHANNELS.mainWindowCloseSettingsChanged, wrapped);
      return () => ipcRenderer.removeListener(DESKTOP_CHANNELS.mainWindowCloseSettingsChanged, wrapped);
    }
  }),
  windowInteraction: Object.freeze({
    get: (): Promise<DesktopWindowInteractionSettings> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.windowInteractionGet).then(parseDesktopWindowInteractionSettings),
    setSwallowActivationClick: (enabled: boolean): Promise<DesktopWindowInteractionSettings> => {
      if (typeof enabled !== "boolean") {
        return Promise.reject(new TypeError("Desktop activation-click setting must be boolean."));
      }
      return ipcRenderer.invoke(DESKTOP_CHANNELS.windowInteractionSet, enabled)
        .then(parseDesktopWindowInteractionSettings);
    },
    onChanged: (listener: (settings: DesktopWindowInteractionSettings) => void): (() => void) => {
      if (typeof listener !== "function") throw new TypeError("Window-interaction listener must be a function.");
      const wrapped = (_event: IpcRendererEvent, value: unknown): void => {
        try {
          listener(parseDesktopWindowInteractionSettings(value));
        } catch {
          // Ignore malformed host messages; the next get remains authoritative.
        }
      };
      ipcRenderer.on(DESKTOP_CHANNELS.windowInteractionChanged, wrapped);
      return () => ipcRenderer.removeListener(DESKTOP_CHANNELS.windowInteractionChanged, wrapped);
    }
  }),
  pageSearch: Object.freeze({
    start: (request: DesktopPageSearchRequest): Promise<number> => {
      if (!isDesktopPageSearchRequest(request)) {
        return Promise.reject(new TypeError("Desktop page search request is invalid."));
      }
      return ipcRenderer.invoke(DESKTOP_CHANNELS.pageSearchStart, request).then(parseDesktopSafeInteger);
    },
    stop: (action: DesktopPageSearchStopAction): Promise<void> => {
      if (!isDesktopPageSearchStopAction(action)) {
        return Promise.reject(new TypeError("Desktop page search stop action is invalid."));
      }
      return ipcRenderer.invoke(DESKTOP_CHANNELS.pageSearchStop, action).then(() => undefined);
    },
    onResult: (listener: (result: DesktopPageSearchResult) => void): (() => void) => {
      if (typeof listener !== "function") throw new TypeError("Desktop page search listener must be a function.");
      const wrapped = (_event: IpcRendererEvent, value: unknown): void => {
        const result = parseDesktopPageSearchResult(value);
        if (result !== undefined) listener(result);
      };
      ipcRenderer.on(DESKTOP_CHANNELS.pageSearchResult, wrapped);
      return () => ipcRenderer.removeListener(DESKTOP_CHANNELS.pageSearchResult, wrapped);
    }
  }),
  applicationMenu: Object.freeze({
    configure: (patch: DesktopApplicationMenuConfigurationPatch): Promise<void> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.applicationMenuConfigure, patch),
    onCommand: (listener: (command: DesktopApplicationMenuCommand) => void): (() => void) => {
      if (typeof listener !== "function") throw new TypeError("Application-menu listener must be a function.");
      const wrapped = (_event: IpcRendererEvent, command: unknown): void => {
        if (isDesktopApplicationMenuCommand(command)) listener(command);
      };
      ipcRenderer.on(DESKTOP_CHANNELS.applicationMenuCommand, wrapped);
      return () => ipcRenderer.removeListener(DESKTOP_CHANNELS.applicationMenuCommand, wrapped);
    }
  }),
  inspectorWindow: Object.freeze({
    activate: (occurrence?: string): Promise<boolean> => {
      if (occurrence !== undefined && (typeof occurrence !== "string" || !/^[0-9a-f-]{36}$/u.test(occurrence))) throw new TypeError("Inspector occurrence is invalid.");
      return occurrence === undefined ? ipcRenderer.invoke(DESKTOP_CHANNELS.inspectorWindowActivate)
        : ipcRenderer.invoke(DESKTOP_CHANNELS.inspectorWindowActivate, occurrence);
    },
    onClosed: (listener: (event: { readonly occurrence: string; readonly reason: "user" | "child-failure" }) => void): (() => void) => {
      if (typeof listener !== "function") throw new TypeError("Inspector window listener must be a function.");
      const wrapped = (_event: IpcRendererEvent, value: unknown): void => {
        if (typeof value !== "object" || value === null) return;
        const occurrence = Reflect.get(value, "occurrence");
        const reason = Reflect.get(value, "reason");
        if (typeof occurrence !== "string" || occurrence.length === 0 || occurrence.length > 128 ||
          (reason !== "user" && reason !== "child-failure")) return;
        listener({ occurrence, reason });
      };
      ipcRenderer.on(DESKTOP_CHANNELS.inspectorWindowClosed, wrapped);
      return () => ipcRenderer.removeListener(DESKTOP_CHANNELS.inspectorWindowClosed, wrapped);
    }
  }),
  selectionContextMenu: Object.freeze({
    setLocale: (locale: DesktopLocale): Promise<void> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.selectionContextMenuSetLocale, locale),
    onAddToChat: (listener: () => void): (() => void) => {
      if (typeof listener !== "function") throw new TypeError("Selection context-menu listener must be a function.");
      const wrapped = (): void => listener();
      ipcRenderer.on(DESKTOP_CHANNELS.selectionContextMenuAddToChat, wrapped);
      return () => ipcRenderer.removeListener(DESKTOP_CHANNELS.selectionContextMenuAddToChat, wrapped);
    }
  }),
  setTrayIcon: (dataUrl: string): Promise<void> =>
    ipcRenderer.invoke(DESKTOP_CHANNELS.traySetIcon, mainDocumentOccurrence, dataUrl),
  notify: (notification: DesktopNotification): Promise<void> =>
    ipcRenderer.invoke(DESKTOP_CHANNELS.notify, mainDocumentOccurrence, notification),
  attention: Object.freeze({
    mark: (key: DesktopAttentionKey): Promise<void> => invokeDesktopAttention(
      DESKTOP_CHANNELS.attentionMark,
      key
    ),
    clear: (key: DesktopAttentionKey): Promise<void> => invokeDesktopAttention(
      DESKTOP_CHANNELS.attentionClear,
      key
    )
  }),
  nativeTaskStatus: Object.freeze({
    acknowledgeFocus: (sessionId: string, token: string): Promise<void> => {
      if (!mainDocumentOccurrence || !nativeIdentity(sessionId, 1024) || !nativeIdentity(token, 2048)) return Promise.reject(new TypeError("Invalid native task focus receipt."));
      return ipcRenderer.invoke(DESKTOP_CHANNELS.nativeTaskStatusAcknowledgeFocus, mainDocumentOccurrence, sessionId, token);
    },
    finishCompletion: (sessionId: string, token: string, accepted: boolean): Promise<void> => {
      if (!mainDocumentOccurrence || !nativeIdentity(sessionId, 1024) || !nativeIdentity(token, 2048) || typeof accepted !== "boolean") {
        return Promise.reject(new TypeError("Invalid native task completion receipt."));
      }
      return ipcRenderer.invoke(DESKTOP_CHANNELS.nativeTaskStatusCompletionResult, mainDocumentOccurrence, sessionId, token, accepted);
    },
    getSettings: (): Promise<DesktopNativeTaskStatusSettings> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.nativeTaskStatusGetSettings).then(parseDesktopNativeTaskStatusSettings),
    setSettings: (settings: DesktopNativeTaskStatusSettings): Promise<DesktopNativeTaskStatusSettings> => {
      let parsed: DesktopNativeTaskStatusSettings;
      try {
        parsed = parseDesktopNativeTaskStatusSettings(settings);
      } catch (error) {
        return Promise.reject(error);
      }
      return ipcRenderer.invoke(DESKTOP_CHANNELS.nativeTaskStatusSetSettings, parsed)
        .then(parseDesktopNativeTaskStatusSettings);
    },
    getDisplays: (): Promise<readonly DesktopNativeTaskStatusDisplay[]> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.nativeTaskStatusGetDisplays).then(parseDesktopNativeTaskStatusDisplays),
    previewSound: (sound: DesktopNativeTaskStatusSoundChoice): Promise<void> => {
      let parsed: DesktopNativeTaskStatusSoundChoice;
      try {
        parsed = parseNativeTaskStatusSoundChoice(sound);
      } catch (error) {
        return Promise.reject(error);
      }
      return ipcRenderer.invoke(DESKTOP_CHANNELS.nativeTaskStatusPreviewSound, parsed).then(() => undefined);
    },
    selectSoundFile: (): Promise<DesktopNativeTaskStatusSoundFileSelection> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.nativeTaskStatusSelectSoundFile).then(parseNativeTaskStatusSoundFileSelection),
    publish: (snapshot: DesktopNativeTaskStatusSnapshot): Promise<void> => {
      let parsed: DesktopNativeTaskStatusSnapshot;
      try {
        parsed = parseDesktopNativeTaskStatusSnapshot(snapshot);
      } catch (error) {
        return Promise.reject(error);
      }
      return ipcRenderer.invoke(DESKTOP_CHANNELS.nativeTaskStatusPublish, mainDocumentOccurrence, nativeTaskStatusProjectionRevision, parsed);
    },
    focusTask: async (sessionId: string, partnerId?: string, token?: string): Promise<boolean> => {
      if (!mainDocumentOccurrence || !nativeIdentity(sessionId, 1024) || partnerId !== undefined && !nativeIdentity(partnerId, 256)
        || token !== undefined && !nativeIdentity(token, 2048)) throw new TypeError("Invalid native task focus request.");
      const result: unknown = await ipcRenderer.invoke(DESKTOP_CHANNELS.nativeTaskStatusFocusTask,
        mainDocumentOccurrence, nativeTaskStatusProjectionRevision, sessionId, partnerId, token);
      if (typeof result !== "boolean") throw new TypeError("Invalid native task focus result.");
      return result;
    },
    focusGroup: async (target: DesktopPartnerWindowOwner): Promise<boolean> => {
      if (!isDesktopPartnerWindowOwner(target) || target.kind !== "group" || !target.messageLink) {
        throw new TypeError("Group focus requires a message in its original window.");
      }
      const result: unknown = await ipcRenderer.invoke(DESKTOP_CHANNELS.nativeTaskStatusFocusGroup,
        mainDocumentOccurrence, nativeTaskStatusProjectionRevision, target);
      if (typeof result !== "boolean") throw new TypeError("Invalid group focus result.");
      return result;
    },
    publishGroups: async (groups: readonly import("@joko/contracts").NativeTaskStatusGroup[]): Promise<boolean> => {
      const parsed = nativeTaskStatusContract.parseGroups(groups);
      return await ipcRenderer.invoke(DESKTOP_CHANNELS.nativeTaskStatusPublishGroups,
        mainDocumentOccurrence, nativeTaskStatusProjectionRevision, parsed) === true;
    },
    setVisibleSessions: (sessionIds: readonly string[]): Promise<void> => {
      let parsed: readonly string[];
      try {
        parsed = parseNativeTaskStatusVisibleSessionIds(sessionIds);
      } catch (error) {
        return Promise.reject(error);
      }
      return ipcRenderer.invoke(DESKTOP_CHANNELS.nativeTaskStatusSetVisibleSessions, mainDocumentOccurrence, nativeTaskStatusProjectionRevision, parsed).then(() => undefined);
    },
    onProjectionRequested: (listener: (refresh: boolean) => void): (() => void) => {
      if (typeof listener !== "function") throw new TypeError("Native task-status projection listener must be a function.");
      nativeTaskStatusProjectionListeners.add(listener);
      return () => { nativeTaskStatusProjectionListeners.delete(listener); };
    },
    onAction: (listener: (action: DesktopNativeTaskStatusAction) => void): (() => void) => {
      if (typeof listener !== "function") throw new TypeError("Native task-status action listener must be a function.");
      const wrapped = (_event: IpcRendererEvent, value: unknown): void => {
        const action = parseDesktopNativeTaskStatusAction(value);
        if (action !== undefined) listener(action);
      };
      ipcRenderer.on(DESKTOP_CHANNELS.nativeTaskStatusAction, wrapped);
      return () => ipcRenderer.removeListener(DESKTOP_CHANNELS.nativeTaskStatusAction, wrapped);
    },
    onSettingsChanged: (listener: (settings: DesktopNativeTaskStatusSettings) => void): (() => void) => {
      if (typeof listener !== "function") throw new TypeError("Native task-status settings listener must be a function.");
      const wrapped = (_event: IpcRendererEvent, value: unknown): void => {
        try {
          listener(parseDesktopNativeTaskStatusSettings(value));
        } catch {
          // Ignore malformed host messages; getSettings remains authoritative.
        }
      };
      ipcRenderer.on(DESKTOP_CHANNELS.nativeTaskStatusSettingsChanged, wrapped);
      return () => ipcRenderer.removeListener(DESKTOP_CHANNELS.nativeTaskStatusSettingsChanged, wrapped);
    }
  }),
  loginItem: Object.freeze({
    get: (): Promise<DesktopLoginItemState> => ipcRenderer.invoke(DESKTOP_CHANNELS.loginItemGet).then(parseDesktopLoginItemState),
    set: (enabled: boolean): Promise<DesktopLoginItemState> => {
      if (typeof enabled !== "boolean") return Promise.reject(new TypeError("Login startup requires one boolean."));
      return ipcRenderer.invoke(DESKTOP_CHANNELS.loginItemSet, enabled).then(parseDesktopLoginItemState);
    }
  }),
  power: Object.freeze({
    getKeepAwake: (): Promise<DesktopKeepAwakeSettings> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.keepAwakeGet).then(parseDesktopKeepAwakeSettings),
    setKeepAwake: (enabled: boolean): Promise<DesktopKeepAwakeSettings> => {
      if (typeof enabled !== "boolean") return Promise.reject(new TypeError("Desktop keep-awake state must be boolean."));
      return ipcRenderer.invoke(DESKTOP_CHANNELS.keepAwakeSet, enabled).then(parseDesktopKeepAwakeSettings);
    },
    onKeepAwakeChanged: (listener: (settings: DesktopKeepAwakeSettings) => void): (() => void) => {
      if (typeof listener !== "function") throw new TypeError("Desktop keep-awake listener must be a function.");
      const wrapped = (_event: IpcRendererEvent, value: unknown): void => {
        let settings: DesktopKeepAwakeSettings;
        try {
          settings = parseDesktopKeepAwakeSettings(value);
        } catch {
          // Ignore malformed host messages; getKeepAwake remains authoritative.
          return;
        }
        listener(settings);
      };
      ipcRenderer.on(DESKTOP_CHANNELS.keepAwakeChanged, wrapped);
      return () => ipcRenderer.removeListener(DESKTOP_CHANNELS.keepAwakeChanged, wrapped);
    }
  }),
  modelCatalog: Object.freeze({
    onRefreshLifecycle: (
      listener: (hint: DesktopProviderModelRefreshLifecycleHint) => void
    ): (() => void) => {
      if (typeof listener !== "function") throw new TypeError("Provider model refresh listener must be a function.");
      const wrapped = (_event: IpcRendererEvent, value: unknown): void => {
        if (value === "system-resume" || value === "screen-unlock" || value === "meaningful-foreground") {
          listener(value);
        }
      };
      ipcRenderer.on(DESKTOP_CHANNELS.providerModelRefreshLifecycle, wrapped);
      return () => ipcRenderer.removeListener(DESKTOP_CHANNELS.providerModelRefreshLifecycle, wrapped);
    }
  }),
  localAsr: Object.freeze<DesktopLocalAsrApi>({
    status: () => ipcRenderer.invoke("joko:local-asr", "status"),
    download: () => ipcRenderer.invoke("joko:local-asr", "download"),
    cancelDownload: () => ipcRenderer.invoke("joko:local-asr", "cancelDownload"),
    capabilities: profile => ipcRenderer.invoke("joko:local-asr", "capabilities", profile),
    start: (profile, id, locale, retry) => ipcRenderer.invoke("joko:local-asr", "start", profile, id, locale, retry),
    append: (profile, id, seq, audio, ms, voiced) => ipcRenderer.invoke("joko:local-asr", "append", profile, id, seq, audio, ms, voiced),
    stop: (profile, id, seq) => ipcRenderer.invoke("joko:local-asr", "stop", profile, id, seq),
    cancel: (profile, id) => ipcRenderer.invoke("joko:local-asr", "cancel", profile, id),
    read: (profile, id) => ipcRenderer.invoke("joko:local-asr", "read", profile, id)
  }),
  voiceSpeaker: Object.freeze<DesktopSpeakerApi>({
    status: (id) => ipcRenderer.invoke("joko:voice-speaker", "status", id),
    download: (id) => ipcRenderer.invoke("joko:voice-speaker", "download", id),
    enroll: (id, clips) => ipcRenderer.invoke("joko:voice-speaker", "enroll", id, clips),
    configure: (id, change) => ipcRenderer.invoke("joko:voice-speaker", "configure", id, change),
    remove: (id) => ipcRenderer.invoke("joko:voice-speaker", "remove", id),
    begin: (id) => ipcRenderer.invoke("joko:voice-speaker", "begin", id),
    push: (id, chunk) => ipcRenderer.invoke("joko:voice-speaker", "push", id, chunk),
    finish: (id) => ipcRenderer.invoke("joko:voice-speaker", "finish", id),
    cancel: (id) => ipcRenderer.invoke("joko:voice-speaker", "cancel", id)
  }),
  performanceRecording: Object.freeze({
    run: (command: PerformanceRecordingCommand, profileId: string): Promise<PerformanceRecordingPhase> =>
      ipcRenderer.invoke("joko:performance-recording", command, profileId),
    onOpen: (listener: () => void): (() => void) => {
      const callback = () => listener();
      ipcRenderer.on("joko:performance-recording:open", callback);
      return () => ipcRenderer.removeListener("joko:performance-recording:open", callback);
    }
  }),
  previewProjectConfiguration: (profileId: string, backend: unknown, files: unknown, scripts: unknown) =>
    ipcRenderer.invoke("joko:project-configuration-preview", profileId, backend, files, scripts),
  microphone: Object.freeze({
    getPermission: (): Promise<DesktopMicrophonePermissionSnapshot> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.microphoneGetPermission).then(parseDesktopMicrophonePermissionSnapshot),
    openSettings: (): Promise<boolean> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.microphoneOpenSettings).then(parseDesktopBoolean),
    onRelease: (listener: (reason: DesktopMicrophoneReleaseReason) => void): (() => void) => {
      if (typeof listener !== "function") throw new TypeError("Desktop microphone release listener must be a function.");
      const wrapped = (_event: IpcRendererEvent, value: unknown): void => {
        if (value === "system-suspend" || value === "screen-lock") listener(value);
      };
      ipcRenderer.on(DESKTOP_CHANNELS.microphoneRelease, wrapped);
      return () => ipcRenderer.removeListener(DESKTOP_CHANNELS.microphoneRelease, wrapped);
    }
  }),
  globalVoice: Object.freeze({
    ...(process.platform !== "linux" ? {} : { wayland: Object.freeze({
      read: (): Promise<WaylandVoiceStatus | undefined> =>
        ipcRenderer.invoke(DESKTOP_CHANNELS.waylandVoiceStatus).then(parseWaylandVoiceStatus),
      configure: async (): Promise<WaylandVoiceConfiguration> => {
        const answer: unknown = await ipcRenderer.invoke(DESKTOP_CHANNELS.waylandVoiceConfigure);
        return answer === "opened" || answer === "configured" || answer === "cancelled" ? answer : "failed";
      },
      subscribe: (listener: (status: WaylandVoiceStatus) => void): (() => void) => {
        if (typeof listener !== "function") throw new TypeError("Expected a voice shortcut listener.");
        const changed = (_event: IpcRendererEvent, value: unknown): void => {
          const status = parseWaylandVoiceStatus(value);
          if (status) listener(status);
        };
        ipcRenderer.on(DESKTOP_CHANNELS.waylandVoiceChanged, changed);
        return () => ipcRenderer.removeListener(DESKTOP_CHANNELS.waylandVoiceChanged, changed);
      }
    }) }),
    setShortcut: (preference: DesktopGlobalVoiceShortcutPreference): Promise<DesktopGlobalVoiceShortcutResult> => {
      let parsed: DesktopGlobalVoiceShortcutPreference;
      try {
        parsed = parseDesktopGlobalVoiceShortcutPreference(preference);
      } catch (error) {
        return Promise.reject(error);
      }
      return ipcRenderer.invoke(DESKTOP_CHANNELS.globalVoiceSetShortcut, parsed)
        .then(parseDesktopGlobalVoiceShortcutResult);
    },
    startShortcutCapture: (): Promise<boolean> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.globalVoiceShortcutCaptureStart).then(parseDesktopBoolean),
    stopShortcutCapture: (): Promise<void> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.globalVoiceShortcutCaptureStop).then(() => undefined),
    onShortcutCaptureKeys: (listener: (keys: readonly string[]) => void): (() => void) => {
      if (typeof listener !== "function") throw new TypeError("Shortcut capture listener must be a function.");
      const wrapped = (_event: IpcRendererEvent, value: unknown): void => {
        const keys = parseDesktopGlobalVoiceShortcutCaptureKeys(value);
        if (keys !== undefined) listener(keys);
      };
      ipcRenderer.on(DESKTOP_CHANNELS.globalVoiceShortcutCaptureKeys, wrapped);
      return () => ipcRenderer.removeListener(DESKTOP_CHANNELS.globalVoiceShortcutCaptureKeys, wrapped);
    },
    onShortcutRecoveryFailed: (listener: () => void): (() => void) => {
      if (typeof listener !== "function") throw new TypeError("Shortcut recovery listener must be a function.");
      const wrapped = (): void => listener();
      ipcRenderer.on(DESKTOP_CHANNELS.globalVoiceShortcutRecoveryFailed, wrapped);
      return () => ipcRenderer.removeListener(DESKTOP_CHANNELS.globalVoiceShortcutRecoveryFailed, wrapped);
    },
    onShortcutRecovered: (listener: () => void): (() => void) => {
      if (typeof listener !== "function") throw new TypeError("Shortcut recovery listener must be a function.");
      const wrapped = (): void => listener();
      ipcRenderer.on(DESKTOP_CHANNELS.globalVoiceShortcutRecovered, wrapped);
      return () => ipcRenderer.removeListener(DESKTOP_CHANNELS.globalVoiceShortcutRecovered, wrapped);
    },
    consumeShortcutRecoveryFailure: (): Promise<DesktopGlobalVoiceShortcutRecoverySnapshot> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.globalVoiceConsumeShortcutRecoveryFailure)
        .then(parseDesktopGlobalVoiceShortcutRecoverySnapshot),
    setMuteSystemAudio: (enabled: boolean): Promise<void> => {
      if (typeof enabled !== "boolean") return Promise.reject(new TypeError("System audio preference must be boolean."));
      return ipcRenderer.invoke(DESKTOP_CHANNELS.globalVoiceSetMuteSystemAudio, enabled).then(() => undefined);
    },
    publishStatus: (status: DesktopGlobalVoiceStatus): Promise<void> => {
      let parsed: DesktopGlobalVoiceStatus;
      try {
        parsed = parseDesktopGlobalVoiceStatus(status);
      } catch (error) {
        return Promise.reject(error);
      }
      return ipcRenderer.invoke(DESKTOP_CHANNELS.globalVoicePublishStatus, parsed).then(() => undefined);
    },
    commit: (request: DesktopGlobalVoiceCommitRequest): Promise<boolean> => {
      let parsed: DesktopGlobalVoiceCommitRequest;
      try {
        parsed = parseDesktopGlobalVoiceCommitRequest(request);
      } catch (error) {
        return Promise.reject(error);
      }
      return ipcRenderer.invoke(DESKTOP_CHANNELS.globalVoiceCommit, parsed).then(parseDesktopBoolean);
    },
    getAccessibility: (): Promise<DesktopGlobalVoiceAccessibilitySnapshot> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.globalVoiceGetAccessibility).then(parseDesktopGlobalVoiceAccessibilitySnapshot),
    openAccessibility: (): Promise<boolean> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.globalVoiceOpenAccessibility).then(parseDesktopBoolean),
    getInputMonitoring: (): Promise<DesktopGlobalVoiceInputMonitoringSnapshot> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.globalVoiceGetInputMonitoring)
        .then(parseDesktopGlobalVoiceInputMonitoringSnapshot),
    openInputMonitoring: (): Promise<boolean> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.globalVoiceOpenInputMonitoring).then(parseDesktopBoolean),
    onCommand: (listener: (command: DesktopGlobalVoiceCommand) => void): (() => void) => {
      if (typeof listener !== "function") throw new TypeError("Global voice command listener must be a function.");
      const wrapped = (_event: IpcRendererEvent, value: unknown): void => {
        const command = parseDesktopGlobalVoiceCommand(value);
        if (command !== undefined) listener(command);
      };
      ipcRenderer.on(DESKTOP_CHANNELS.globalVoiceCommand, wrapped);
      return () => ipcRenderer.removeListener(DESKTOP_CHANNELS.globalVoiceCommand, wrapped);
    }
  }),
  dedicatedHardware: Object.freeze({
    getDedicatedHardwareState: (): Promise<unknown> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.dedicatedHardwareGetState),
    setDedicatedHardwareSettings: (model: string, settings: unknown): Promise<unknown> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.dedicatedHardwareSetSettings, { model, settings }),
    resetDedicatedHardwareSettings: (model: string, scope: "layout" | "all"): Promise<unknown> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.dedicatedHardwareResetSettings, { model, scope }),
    probeDedicatedHardware: (model: string): Promise<unknown> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.dedicatedHardwareProbe, { model }),
    recoverDedicatedHardwareKeymap: (model: string): Promise<unknown> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.dedicatedHardwareRecoverKeymap, { model }),
    setDedicatedHardwarePreview: (model: string, enabled: boolean): Promise<void> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.dedicatedHardwareSetPreview, { model, enabled }).then(() => undefined),
    publishDedicatedHardwareTasks: (catalog: unknown): Promise<void> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.dedicatedHardwarePublishTasks, mainDocumentOccurrence, catalog).then(() => undefined),
    acknowledgeDedicatedHardwareTaskFocus: (acknowledgement: unknown): Promise<boolean> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.dedicatedHardwareAcknowledgeTaskFocus, acknowledgement).then(parseDesktopBoolean),
    openDedicatedHardwareInputSettings: (): Promise<boolean> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.dedicatedHardwareOpenInputSettings).then(parseDesktopBoolean),
    onDedicatedHardwareStateChanged: (listener: (state: unknown) => void): (() => void) => {
      if (typeof listener !== "function") throw new TypeError("Dedicated hardware state listener must be a function.");
      const wrapped = (_event: IpcRendererEvent, value: unknown): void => listener(value);
      ipcRenderer.on(DESKTOP_CHANNELS.dedicatedHardwareStateChanged, wrapped);
      return () => ipcRenderer.removeListener(DESKTOP_CHANNELS.dedicatedHardwareStateChanged, wrapped);
    },
    onDedicatedHardwareAction: (listener: (action: unknown) => void): (() => void) => {
      if (typeof listener !== "function") throw new TypeError("Dedicated hardware action listener must be a function.");
      const wrapped = (_event: IpcRendererEvent, value: unknown): void => listener(value);
      ipcRenderer.on(DESKTOP_CHANNELS.dedicatedHardwareAction, wrapped);
      return () => ipcRenderer.removeListener(DESKTOP_CHANNELS.dedicatedHardwareAction, wrapped);
    },
    onDedicatedHardwarePreviewInput: (listener: (input: unknown) => void): (() => void) => {
      if (typeof listener !== "function") throw new TypeError("Dedicated hardware preview listener must be a function.");
      const wrapped = (_event: IpcRendererEvent, value: unknown): void => listener(value);
      ipcRenderer.on(DESKTOP_CHANNELS.dedicatedHardwarePreviewInput, wrapped);
      return () => ipcRenderer.removeListener(DESKTOP_CHANNELS.dedicatedHardwarePreviewInput, wrapped);
    }
  }),
  nativeGamepad: Object.freeze({
    getSnapshot: (): Promise<DesktopNativeGamepadSnapshot> => nativeGamepadDocumentOccurrence === undefined
      ? Promise.reject(new Error("Native gamepad input is unavailable for this Document."))
      : ipcRenderer.invoke(DESKTOP_CHANNELS.nativeGamepadGetSnapshot, nativeGamepadDocumentOccurrence)
        .then(parseDesktopNativeGamepadSnapshot),
    setClientState: (state: DesktopNativeGamepadClientState): Promise<DesktopNativeGamepadSnapshot> => {
      let parsed: DesktopNativeGamepadClientState;
      try {
        parsed = parseDesktopNativeGamepadClientState(state);
      } catch (error) {
        return Promise.reject(error);
      }
      if (nativeGamepadDocumentOccurrence === undefined) {
        return Promise.reject(new Error("Native gamepad input is unavailable for this Document."));
      }
      return ipcRenderer.invoke(
        DESKTOP_CHANNELS.nativeGamepadSetClientState,
        nativeGamepadDocumentOccurrence,
        parsed
      )
        .then(parseDesktopNativeGamepadSnapshot);
    },
    probe: (): Promise<DesktopNativeGamepadSnapshot> => nativeGamepadDocumentOccurrence === undefined
      ? Promise.reject(new Error("Native gamepad input is unavailable for this Document."))
      : ipcRenderer.invoke(DESKTOP_CHANNELS.nativeGamepadProbe, nativeGamepadDocumentOccurrence)
        .then(parseDesktopNativeGamepadSnapshot),
    onSnapshot: (listener: (snapshot: DesktopNativeGamepadSnapshot) => void): (() => void) => {
      if (typeof listener !== "function") throw new TypeError("Native gamepad snapshot listener must be a function.");
      const wrapped = (_event: IpcRendererEvent, value: unknown): void => {
        try {
          listener(parseDesktopNativeGamepadSnapshot(value));
        } catch {
          // Ignore values that do not satisfy the exact Desktop bridge contract.
        }
      };
      ipcRenderer.on(DESKTOP_CHANNELS.nativeGamepadSnapshot, wrapped);
      return () => ipcRenderer.removeListener(DESKTOP_CHANNELS.nativeGamepadSnapshot, wrapped);
    }
  }),
  chooseFiles: (): Promise<readonly DesktopFile[]> => ipcRenderer.invoke(DESKTOP_CHANNELS.chooseFiles),
  choosePortableSessionFile: (): Promise<DesktopFile | undefined> =>
    ipcRenderer.invoke(DESKTOP_CHANNELS.choosePortableSessionFile),
  portableSessionSave: Object.freeze({
    choose: (requestId: string, title: string): Promise<boolean> => {
      if (!isNativeFileActionId(requestId) || typeof title !== "string") {
        return Promise.reject(new TypeError("The portable task save selection request is invalid."));
      }
      return ipcRenderer.invoke(DESKTOP_CHANNELS.choosePortableSessionSave, requestId, title).then(parseDesktopBoolean);
    },
    commit: (requestId: string, bytes: Uint8Array): Promise<boolean> => {
      if (!isNativeFileActionId(requestId) || !(bytes instanceof Uint8Array) || bytes.byteLength === 0
        || bytes.byteLength > 256 * 1024 * 1024) {
        return Promise.reject(new TypeError("The portable task save request is invalid."));
      }
      return ipcRenderer.invoke(DESKTOP_CHANNELS.commitPortableSessionSave, requestId, bytes).then(parseDesktopBoolean);
    },
    cancel: (requestId: string): Promise<void> => {
      if (!isNativeFileActionId(requestId)) return Promise.reject(new TypeError("The portable task save identity is invalid."));
      return ipcRenderer.invoke(DESKTOP_CHANNELS.cancelPortableSessionSave, requestId).then(() => undefined);
    }
  }),
  taskSharingInvitations: Object.freeze({
    subscribe: (listener: (invitation: string) => void): (() => void) => {
      if (typeof listener !== "function") throw new TypeError("The invitation listener must be a function.");
      let active = true;
      const delivered = new Set<number>();
      const adopt = (value: unknown): void => {
        if (!active || value === undefined || !mainDocumentOccurrence || !value || typeof value !== "object" || Array.isArray(value)) return;
        const row = value as Record<string, unknown>;
        if (Object.keys(row).sort().join(",") !== "deliveryOccurrence,documentOccurrence,invitation"
          || row["documentOccurrence"] !== mainDocumentOccurrence || typeof row["deliveryOccurrence"] !== "number"
          || !Number.isSafeInteger(row["deliveryOccurrence"]) || row["deliveryOccurrence"] < 1
          || typeof row["invitation"] !== "string" || row["invitation"].length > 8192
          || !row["invitation"].startsWith("joko://shared-task/join#")) return;
        const occurrence = row["deliveryOccurrence"];
        if (!delivered.has(occurrence)) { listener(row["invitation"]); delivered.add(occurrence); }
        void ipcRenderer.invoke(DESKTOP_CHANNELS.taskSharingInvitationAcknowledge,
          { documentOccurrence: mainDocumentOccurrence, deliveryOccurrence: occurrence }).catch(() => undefined);
      };
      const wrapped = (_event: IpcRendererEvent, value: unknown): void => { try { adopt(value); } catch { /* Retain Main's pending offer. */ } };
      ipcRenderer.on(DESKTOP_CHANNELS.taskSharingInvitationDeliver, wrapped);
      void ipcRenderer.invoke(DESKTOP_CHANNELS.taskSharingInvitationTake, mainDocumentOccurrence).then(adopt).catch(() => undefined);
      return () => { active = false; delivered.clear(); ipcRenderer.removeListener(DESKTOP_CHANNELS.taskSharingInvitationDeliver, wrapped); };
    }
  }),
  deepLinks: Object.freeze({
    takePending: (): Promise<DesktopDeepLinkDelivery | undefined> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.deepLinkTakePending, mainDocumentOccurrence).then((value: unknown) =>
        value === undefined ? undefined : requireCurrentDesktopDeepLinkDelivery(value)),
    acknowledge: (acknowledgement: DesktopDeepLinkAcknowledgement): Promise<boolean> => {
      const parsed = parseDesktopDeepLinkAcknowledgement(acknowledgement);
      if (mainDocumentOccurrence === undefined || parsed.documentOccurrence !== mainDocumentOccurrence) {
        return Promise.reject(new TypeError("Desktop deep-link acknowledgement crossed its Document occurrence."));
      }
      return ipcRenderer.invoke(DESKTOP_CHANNELS.deepLinkAcknowledge, parsed).then(parseDesktopBoolean);
    },
    onNavigate: (listener: (delivery: DesktopDeepLinkDelivery) => void): (() => void) => {
      if (typeof listener !== "function") throw new TypeError("Desktop deep-link listener must be a function.");
      const wrapped = (_event: IpcRendererEvent, value: unknown): void => {
        try {
          listener(requireCurrentDesktopDeepLinkDelivery(value));
        } catch {
          // Ignore malformed or retired-Document host messages; the current
          // occurrence's pending pull remains authoritative after a reload.
        }
      };
      ipcRenderer.on(DESKTOP_CHANNELS.deepLinkNavigate, wrapped);
      return () => ipcRenderer.removeListener(DESKTOP_CHANNELS.deepLinkNavigate, wrapped);
    }
  }),
  saveFile: (request: DesktopSaveFileRequest): Promise<boolean> => {
    if (!isDesktopSaveFileRequest(request)) return Promise.reject(new TypeError("The file save request is invalid."));
    return ipcRenderer.invoke(DESKTOP_CHANNELS.saveFile, request).then(parseDesktopBoolean);
  },
  saveWorkspaceDirectory: (request: DesktopWorkspaceDirectoryDownloadRequest): Promise<boolean> => {
    if (typeof request !== "object" || request === null || Object.keys(request).sort().join(",") !== "bytes,directoryName,requestId"
      || !isNativeFileActionRequestId(request.requestId) || !isDesktopSaveFileRequest({
        name: request.directoryName, mediaType: "application/gzip", bytes: request.bytes
      }) || request.bytes.byteLength === 0) return Promise.reject(new TypeError("The directory download request is invalid."));
    return ipcRenderer.invoke(DESKTOP_CHANNELS.saveWorkspaceDirectory, request).then(parseDesktopBoolean);
  },
  cancelWorkspaceDirectoryDownload: (requestId: string): Promise<void> => {
    if (!isNativeFileActionRequestId(requestId)) return Promise.reject(new TypeError("The directory download identity is invalid."));
    return ipcRenderer.invoke(DESKTOP_CHANNELS.cancelWorkspaceDirectoryDownload, requestId).then(() => undefined);
  },
  copyFile: (request: DesktopCopyFileRequest): Promise<DesktopCopyFileResult> => {
    if (typeof request !== "object" || request === null || Object.keys(request).sort().join(",") !== "file,requestId" || !isNativeFileActionRequestId(request.requestId) || !isDesktopSaveFileRequest(request.file)) return Promise.reject(new TypeError("The file copy request is invalid."));
    return ipcRenderer.invoke(DESKTOP_CHANNELS.copyFile, request).then(parseFileCopyResult);
  },
  cancelFileCopy: (requestId: string): Promise<void> => {
    if (!isNativeFileActionRequestId(requestId)) return Promise.reject(new TypeError("The file copy identity is invalid."));
    return ipcRenderer.invoke(DESKTOP_CHANNELS.cancelFileCopy, requestId).then(() => undefined);
  },
  partnerNetworkHtml: {
    open: (request: Parameters<import("@joko/contracts").PartnerNetworkHtmlPreview["open"]>[0]): Promise<boolean> => {
      if (!request || Object.keys(request).sort().join(",") !== "bytes,name,requestId" || !isNativeFileActionId(request.requestId)
        || typeof request.name !== "string" || request.name.length > 255 || !(request.bytes instanceof Uint8Array)
        || !request.bytes.byteLength || request.bytes.byteLength > 2 * 1024 * 1024) return Promise.reject(new TypeError("Invalid room HTML preview."));
      return ipcRenderer.invoke(DESKTOP_CHANNELS.roomHtmlOpen, request).then(value => value === true);
    },
    renew: (id: string): Promise<boolean> => isNativeFileActionId(id) ? ipcRenderer.invoke(DESKTOP_CHANNELS.roomHtmlRenew, id).then(value => value === true) : Promise.resolve(false),
    close: (id: string): Promise<void> => isNativeFileActionId(id) ? ipcRenderer.invoke(DESKTOP_CHANNELS.roomHtmlClose, id).then(() => undefined) : Promise.resolve()
  },
  openFile: (request: DesktopOpenFileRequest): Promise<DesktopOpenFileResult> => {
    if (typeof request !== "object" || request === null || Object.keys(request).sort().join(",") !== "file,requestId" || !isNativeFileActionRequestId(request.requestId) || !isDesktopSaveFileRequest(request.file)) return Promise.reject(new TypeError("The file open request is invalid."));
    return ipcRenderer.invoke(DESKTOP_CHANNELS.openFile, request).then(parseFileOpenResult);
  },
  thumbnailDraftFile: (file: { readonly name: string; readonly bytes: Uint8Array }): Promise<string | undefined> => {
    return ipcRenderer.invoke(DESKTOP_CHANNELS.thumbnailDraftFile, file).then(value => typeof value === "string" ? value : undefined);
  },
  listOpenWithApps: (request: DesktopListOpenWithAppsRequest): Promise<DesktopListOpenWithAppsResult> => {
    if (openWithDocumentOccurrence === undefined) {
      return Promise.reject(new Error("Desktop open-with application enumeration is unavailable."));
    }
    if (!isDesktopListOpenWithAppsRequest(request)) {
      return Promise.reject(new TypeError("The open-with list request is invalid."));
    }
    return ipcRenderer.invoke(DESKTOP_CHANNELS.listOpenWithApps, {
      ...request,
      documentOccurrence: openWithDocumentOccurrence
    }).then(parseListOpenWithAppsResult);
  },
  retireOpenWithApps: (listOccurrence: string): Promise<void> => {
    if (openWithDocumentOccurrence === undefined) {
      return Promise.reject(new Error("Desktop open-with application enumeration is unavailable."));
    }
    if (!isNativeFileActionId(listOccurrence)) {
      return Promise.reject(new TypeError("The open-with list occurrence is invalid."));
    }
    return ipcRenderer.invoke(DESKTOP_CHANNELS.retireOpenWithApps, {
      documentOccurrence: openWithDocumentOccurrence,
      listOccurrence
    }).then(() => undefined);
  },
  openFileWithApp: (request: DesktopOpenFileWithAppRequest): Promise<DesktopOpenFileResult> => {
    if (openWithDocumentOccurrence === undefined) {
      return Promise.reject(new Error("Desktop open-with application enumeration is unavailable."));
    }
    if (!isDesktopOpenFileWithAppRequest(request)) {
      return Promise.reject(new TypeError("The file open-with request is invalid."));
    }
    return ipcRenderer.invoke(DESKTOP_CHANNELS.openFileWithApp, {
      ...request,
      documentOccurrence: openWithDocumentOccurrence
    }).then(parseFileOpenResult);
  },
  cancelFileOpen: (requestId: string): Promise<void> => {
    if (!isNativeFileActionRequestId(requestId)) return Promise.reject(new TypeError("The file open identity is invalid."));
    return ipcRenderer.invoke(
      DESKTOP_CHANNELS.cancelFileOpen,
      requestId,
      ...(openWithDocumentOccurrence === undefined ? [] : [openWithDocumentOccurrence])
    ).then(() => undefined);
  },
  revealArtifactSource: (
    request: DesktopRevealArtifactSourceRequest
  ): Promise<DesktopRevealArtifactSourceResult> => {
    if (!isDesktopRevealArtifactSourceRequest(request)) {
      return Promise.reject(new TypeError("The Artifact source reveal request is invalid."));
    }
    return ipcRenderer.invoke(DESKTOP_CHANNELS.revealArtifactSource, request).then(parseArtifactSourceRevealResult);
  },
  cancelArtifactSourceReveal: (requestId: string): Promise<void> => {
    if (!isNativeFileActionRequestId(requestId)) {
      return Promise.reject(new TypeError("The Artifact source reveal identity is invalid."));
    }
    return ipcRenderer.invoke(DESKTOP_CHANNELS.cancelArtifactSourceReveal, requestId).then(() => undefined);
  },
  openWorkspaceFileSource: (request: DesktopWorkspaceFileSourceRequest): Promise<DesktopWorkspaceFileSourceResult> =>
    ipcRenderer.invoke(DESKTOP_CHANNELS.openWorkspaceFileSource, request).then(parseWorkspaceFileSourceResult),
  cancelWorkspaceFileSource: (requestId: string): Promise<void> => {
    if (!isNativeFileActionRequestId(requestId)) return Promise.reject(new TypeError("The Workspace PDF action identity is invalid."));
    return ipcRenderer.invoke(DESKTOP_CHANNELS.cancelWorkspaceFileSource, requestId).then(() => undefined);
  },
  discovery: Object.freeze({
    scan: (): Promise<readonly DesktopDiscoveredNode[]> => ipcRenderer.invoke(DESKTOP_CHANNELS.discoveryScan)
  }),
  managedOrchestrator: Object.freeze({
    getConnection: (): Promise<DesktopManagedOrchestratorConnection | undefined> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.managedOrchestratorGetConnection),
    getStatus: (): Promise<DesktopManagedOrchestratorStatus> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.managedOrchestratorGetStatus),
    onDatabaseCorrupted: (callback: () => void): (() => void) => {
      const observed = () => callback();
      ipcRenderer.on(DESKTOP_CHANNELS.managedOrchestratorDatabaseCorrupted, observed);
      return () => { ipcRenderer.removeListener(DESKTOP_CHANNELS.managedOrchestratorDatabaseCorrupted, observed); };
    },
    retry: (): Promise<DesktopManagedOrchestratorStatus> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.managedOrchestratorRetry),
    adoptConnection: (connection: DesktopManagedOrchestratorConnection): Promise<DesktopManagedOrchestratorStatus> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.managedOrchestratorAdoptConnection, connection),
    completeLogout: (): Promise<DesktopManagedOrchestratorStatus> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.managedOrchestratorCompleteLogout)
  }),
  remoteDesktop: Object.freeze({
    ...(mainDocumentOccurrence === undefined ? {} : { settingsNavigation: Object.freeze({
      subscribe: (callback: (id: string, link?: string) => void): (() => void) => {
        const observed = (_event: IpcRendererEvent, document: unknown, id: unknown, link: unknown) => {
          if (document !== mainDocumentOccurrence || !isDesktopDeepLinkOccurrence(id)
            || link !== undefined && (typeof link !== "string" || link.length > 2048 || !link.startsWith("joko://settings-link/"))) return;
          callback(id, link);
        };
        ipcRenderer.on("joko:remote-settings:offer", observed);
        return () => { ipcRenderer.removeListener("joko:remote-settings:offer", observed); };
      },
      claim: (id: string): Promise<boolean> => !isDesktopDeepLinkOccurrence(id) ? Promise.resolve(false)
        : ipcRenderer.invoke("joko:remote-settings:claim", mainDocumentOccurrence, id).then(parseDesktopBoolean),
      finish: (id: string, mounted: boolean): Promise<boolean> =>
        !isDesktopDeepLinkOccurrence(id) || typeof mounted !== "boolean" ? Promise.resolve(false)
          : ipcRenderer.invoke("joko:remote-settings:finish", mainDocumentOccurrence, id, mounted).then(parseDesktopBoolean)
    }) }),
    ...(mainDocumentOccurrence === undefined ? {} : { consent: Object.freeze({
      read: (): Promise<import("@joko/contracts").DesktopRemoteDesktopConsentPrompt | undefined> =>
        ipcRenderer.invoke("joko:remote-desktop-consent:read", mainDocumentOccurrence),
      answer: (requestId: string, approve: boolean): Promise<boolean> =>
        ipcRenderer.invoke("joko:remote-desktop-consent:answer", mainDocumentOccurrence, requestId, approve),
      subscribe: (callback: (prompt: import("@joko/contracts").DesktopRemoteDesktopConsentPrompt | undefined) => void): (() => void) => {
        const observed = (_event: IpcRendererEvent, prompt: import("@joko/contracts").DesktopRemoteDesktopConsentPrompt | undefined) => callback(prompt);
        ipcRenderer.on("joko:remote-desktop-consent:changed", observed);
        return () => { ipcRenderer.removeListener("joko:remote-desktop-consent:changed", observed); };
      }
    }) }),
    setAppearance: (dark: boolean): Promise<void> => mainDocumentOccurrence === undefined || typeof dark !== "boolean"
      ? Promise.reject(new TypeError("Remote Desktop appearance requires the current main Document and a boolean."))
      : ipcRenderer.invoke(DESKTOP_CHANNELS.remoteDesktopSetAppearance, mainDocumentOccurrence, dark),
    getState: (refreshWindowsSupport?: boolean): Promise<DesktopRemoteDesktopSnapshot> => {
      if (refreshWindowsSupport !== undefined && typeof refreshWindowsSupport !== "boolean") {
        return Promise.reject(new TypeError("Remote Desktop support refresh must be boolean."));
      }
      if (mainDocumentOccurrence === undefined) {
        return Promise.reject(new Error("Remote Desktop settings are unavailable outside the main Joko window."));
      }
      return (refreshWindowsSupport === undefined
        ? ipcRenderer.invoke(DESKTOP_CHANNELS.remoteDesktopGetState, mainDocumentOccurrence)
        : ipcRenderer.invoke(DESKTOP_CHANNELS.remoteDesktopGetState, mainDocumentOccurrence, refreshWindowsSupport))
        .then(parseDesktopRemoteDesktopSnapshot);
    },
    setEnabled: (enabled: boolean): Promise<DesktopRemoteDesktopSnapshot> => {
      if (typeof enabled !== "boolean") {
        return Promise.reject(new TypeError("Remote Desktop enabled state must be boolean."));
      }
      if (mainDocumentOccurrence === undefined) {
        return Promise.reject(new Error("Remote Desktop settings are unavailable outside the main Joko window."));
      }
      return ipcRenderer.invoke(DESKTOP_CHANNELS.remoteDesktopSetEnabled, mainDocumentOccurrence, enabled)
        .then(parseDesktopRemoteDesktopSnapshot);
    },
    configureWindowsSupport: (enabled: boolean): Promise<DesktopRemoteDesktopSnapshot> => {
      if (typeof enabled !== "boolean") {
        return Promise.reject(new TypeError("Remote Desktop service authorization must be boolean."));
      }
      if (mainDocumentOccurrence === undefined) {
        return Promise.reject(new Error("Remote Desktop settings are unavailable outside the main Joko window."));
      }
      return ipcRenderer.invoke(DESKTOP_CHANNELS.remoteDesktopConfigureWindowsSupport, mainDocumentOccurrence, enabled)
        .then(parseDesktopRemoteDesktopSnapshot);
    },
    disconnect: (): Promise<DesktopRemoteDesktopSnapshot> => mainDocumentOccurrence === undefined
      ? Promise.reject(new Error("Remote Desktop settings are unavailable outside the main Joko window."))
      : ipcRenderer.invoke(DESKTOP_CHANNELS.remoteDesktopDisconnect, mainDocumentOccurrence)
        .then(parseDesktopRemoteDesktopSnapshot),
    getPermissions: (): Promise<DesktopRemoteDesktopPermissions> => mainDocumentOccurrence === undefined
      ? Promise.reject(new Error("Remote Desktop settings are unavailable outside the main Joko window."))
      : ipcRenderer.invoke(DESKTOP_CHANNELS.remoteDesktopGetPermissions, mainDocumentOccurrence)
        .then(parseDesktopRemoteDesktopPermissions),
    showPermissionGuide: (): Promise<DesktopRemoteDesktopPermissions> => mainDocumentOccurrence === undefined
      ? Promise.reject(new Error("Remote Desktop settings are unavailable outside the main Joko window."))
      : ipcRenderer.invoke(DESKTOP_CHANNELS.remoteDesktopShowPermissionGuide, mainDocumentOccurrence)
        .then(parseDesktopRemoteDesktopPermissions),
    onStateChanged: (listener: (state: DesktopRemoteDesktopSnapshot) => void): (() => void) => {
      if (typeof listener !== "function") throw new TypeError("Remote Desktop state listener must be a function.");
      const wrapped = (_event: IpcRendererEvent, value: unknown): void => {
        try { listener(parseDesktopRemoteDesktopSnapshot(value)); }
        catch { /* Ignore malformed host messages; the next get remains authoritative. */ }
      };
      ipcRenderer.on(DESKTOP_CHANNELS.remoteDesktopStateChanged, wrapped);
      return () => ipcRenderer.removeListener(DESKTOP_CHANNELS.remoteDesktopStateChanged, wrapped);
    }
  }),
  credentials: Object.freeze({
    get: (profileId: string): Promise<string | undefined> => ipcRenderer.invoke(DESKTOP_CHANNELS.credentialGet, profileId),
    set: (profileId: string, secret: string): Promise<void> => ipcRenderer.invoke(DESKTOP_CHANNELS.credentialSet, profileId, secret),
    delete: (profileId: string): Promise<void> => ipcRenderer.invoke(DESKTOP_CHANNELS.credentialDelete, profileId)
  }),
  openExternal: (url: string): Promise<void> => ipcRenderer.invoke(DESKTOP_CHANNELS.openExternal, url),
  checkForUpdates: (): Promise<DesktopUpdateCheckResult> => ipcRenderer.invoke(DESKTOP_CHANNELS.updateCheck),
  updates: Object.freeze({
    getStatus: (): Promise<DesktopUpdateStatus> => ipcRenderer.invoke(DESKTOP_CHANNELS.updateGetStatus),
    check: (): Promise<DesktopUpdateCheckResult> => ipcRenderer.invoke(DESKTOP_CHANNELS.updateCheck),
    relaunch: (request: DesktopUpdateRelaunchRequest): Promise<DesktopUpdateRelaunchResult> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.updateRelaunch, request),
    relaunchStartup: (): Promise<DesktopUpdateRelaunchResult> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.updateStartupRelaunch),
    retryStartup: (): Promise<DesktopUpdateCheckResult> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.updateStartupRetry),
    getAutoRelaunchSettings: (): Promise<DesktopUpdateAutoRelaunchSettings> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.updateAutoRelaunchSettingsGet).then(parseDesktopUpdateAutoRelaunchSettings),
    setAutoRelaunchOnIdle: (autoRelaunchOnIdle: boolean): Promise<DesktopUpdateAutoRelaunchSettings> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.updateAutoRelaunchSettingsSet, { autoRelaunchOnIdle })
        .then(parseDesktopUpdateAutoRelaunchSettings),
    resetAutoRelaunchSettings: (): Promise<DesktopUpdateAutoRelaunchSettings> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.updateAutoRelaunchSettingsReset).then(parseDesktopUpdateAutoRelaunchSettings),
    onAutoRelaunchSettings: (listener: (settings: DesktopUpdateAutoRelaunchSettings) => void): (() => void) => {
      if (typeof listener !== "function") throw new TypeError("Desktop idle update settings listener must be a function.");
      const wrapped = (_event: IpcRendererEvent, value: unknown): void => {
        try {
          listener(parseDesktopUpdateAutoRelaunchSettings(value));
        } catch {
          // Ignore malformed host messages; the next get remains authoritative.
        }
      };
      ipcRenderer.on(DESKTOP_CHANNELS.updateAutoRelaunchSettingsChanged, wrapped);
      return () => ipcRenderer.removeListener(DESKTOP_CHANNELS.updateAutoRelaunchSettingsChanged, wrapped);
    },
    getChannelSettings: (): Promise<DesktopUpdateChannelSettings> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.updateChannelSettingsGet).then(parseDesktopUpdateChannelSettings),
    setBetaChannelEnabled: (enableBeta: boolean): Promise<DesktopUpdateChannelSettings> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.updateChannelSettingsSet, { enableBeta })
        .then(parseDesktopUpdateChannelSettings),
    resetChannelSettings: (): Promise<DesktopUpdateChannelSettings> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.updateChannelSettingsReset).then(parseDesktopUpdateChannelSettings),
    probeBetaChannel: (): Promise<DesktopUpdateChannelProbeResult> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.updateChannelProbeBeta).then(parseDesktopUpdateChannelProbeResult),
    relaunchForChannelChange: (request: DesktopUpdateChannelRelaunchRequest): Promise<DesktopUpdateRelaunchResult> =>
      ipcRenderer.invoke(DESKTOP_CHANNELS.updateChannelRelaunch, request).then(parseDesktopUpdateRelaunchResult),
    onChannelSettings: (listener: (settings: DesktopUpdateChannelSettings) => void): (() => void) => {
      if (typeof listener !== "function") throw new TypeError("Desktop update channel listener must be a function.");
      const wrapped = (_event: IpcRendererEvent, value: unknown): void => {
        try {
          listener(parseDesktopUpdateChannelSettings(value));
        } catch {
          // Ignore malformed host messages; the next get remains authoritative.
        }
      };
      ipcRenderer.on(DESKTOP_CHANNELS.updateChannelSettingsChanged, wrapped);
      return () => ipcRenderer.removeListener(DESKTOP_CHANNELS.updateChannelSettingsChanged, wrapped);
    },
    onStatus: (listener: (status: DesktopUpdateStatus) => void): (() => void) => {
      if (typeof listener !== "function") throw new TypeError("Desktop update status listener must be a function.");
      const wrapped = (_event: IpcRendererEvent, value: unknown): void => {
        if (isDesktopUpdateStatus(value)) listener(value);
      };
      ipcRenderer.on(DESKTOP_CHANNELS.updateStatus, wrapped);
      return () => ipcRenderer.removeListener(DESKTOP_CHANNELS.updateStatus, wrapped);
    }
  })
});

contextBridge.exposeInMainWorld("jokoDesktop", desktopApi);

function parseDesktopRemoteDesktopPermissions(value: unknown): DesktopRemoteDesktopPermissions {
  if (!exactRemoteDesktopRecord(value, ["screenRecording", "accessibility"])
    || !isRemoteDesktopPermissionStatus(value["screenRecording"])
    || !isRemoteDesktopPermissionStatus(value["accessibility"])) {
    throw new TypeError("Remote Desktop permissions are invalid.");
  }
  return Object.freeze({
    screenRecording: value["screenRecording"],
    accessibility: value["accessibility"]
  });
}

function parseDesktopRemoteDesktopSnapshot(value: unknown): DesktopRemoteDesktopSnapshot {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Remote Desktop state is invalid.");
  }
  const candidate = value as Record<string, unknown>;
  const keys = candidate["active"] === true
    ? ["enabled", "active", "controlling", "controllerDeviceId", "displayId", "permissions"]
    : ["enabled", "active", "controlling", "permissions"];
  const hasWindowsSupport = Object.hasOwn(candidate, "windowsSupport");
  if (hasWindowsSupport) keys.push("windowsSupport");
  const hasDiagnostic = Object.hasOwn(candidate, "windowsSupportDiagnostic");
  if (hasDiagnostic) keys.push("windowsSupportDiagnostic");
  const diagnostic = hasDiagnostic ? parseWindowsSupportDiagnostic(candidate["windowsSupportDiagnostic"]) : undefined;
  const hasOverlay = Object.hasOwn(candidate, "overlayVisible");
  if (hasOverlay) keys.push("overlayVisible");
  if (!exactRemoteDesktopRecord(candidate, keys)
    || typeof candidate["enabled"] !== "boolean"
    || typeof candidate["active"] !== "boolean"
    || typeof candidate["controlling"] !== "boolean"
    || (hasOverlay && typeof candidate["overlayVisible"] !== "boolean")
    || (hasWindowsSupport && !isRemoteDesktopWindowsSupport(candidate["windowsSupport"]))
    || (hasDiagnostic && !hasWindowsSupport)
    || (!candidate["active"] && candidate["controlling"])
    || (candidate["active"] && (!boundedRemoteDesktopIdentity(candidate["controllerDeviceId"])
      || !boundedRemoteDesktopIdentity(candidate["displayId"])))) {
    throw new TypeError("Remote Desktop state is invalid.");
  }
  const permissions = parseDesktopRemoteDesktopPermissions(candidate["permissions"]);
  const windowsSupport = isRemoteDesktopWindowsSupport(candidate["windowsSupport"])
    ? { windowsSupport: candidate["windowsSupport"], ...(diagnostic === undefined ? {} : { windowsSupportDiagnostic: diagnostic }) } : {};
  return candidate["active"]
    ? Object.freeze({
        enabled: candidate["enabled"],
        active: true,
        controlling: candidate["controlling"],
        ...(hasOverlay ? { overlayVisible: candidate["overlayVisible"] as boolean } : {}),
        controllerDeviceId: candidate["controllerDeviceId"] as string,
        displayId: candidate["displayId"] as string,
        permissions,
        ...windowsSupport
      })
    : Object.freeze({
        enabled: candidate["enabled"],
        active: false,
        controlling: false,
        permissions,
        ...windowsSupport
      });
}

function isRemoteDesktopWindowsSupport(value: unknown): value is NonNullable<DesktopRemoteDesktopSnapshot["windowsSupport"]> {
  return value === "ready" || value === "missing" || value === "installRequired" || value === "unavailable";
}

function parseWindowsSupportDiagnostic(value: unknown): NonNullable<DesktopRemoteDesktopSnapshot["windowsSupportDiagnostic"]> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError("Invalid Windows setup diagnostic.");
  const record = value as Record<string, unknown>;
  const child = Object.hasOwn(record, "childStep");
  const step = (candidate: unknown): candidate is string => typeof candidate === "string" && /^[a-z][a-z-]{0,31}$/u.test(candidate);
  if (!exactRemoteDesktopRecord(record, child ? ["step", "childStep", "osError"] : ["step", "osError"])
    || !step(record["step"]) || (child && !step(record["childStep"]))
    || typeof record["osError"] !== "number" || !Number.isSafeInteger(record["osError"])
    || record["osError"] < 0 || record["osError"] > 0x00ff_ffff) throw new TypeError("Invalid Windows setup diagnostic.");
  return Object.freeze({ step: record["step"], osError: record["osError"], ...(child ? { childStep: record["childStep"] as string } : {}) });
}

function exactRemoteDesktopRecord(
  value: unknown,
  keys: readonly string[]
): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length
    && actual.every((key, index) => key === expected[index]);
}

function isRemoteDesktopPermissionStatus(
  value: unknown
): value is DesktopRemoteDesktopPermissions["screenRecording"] {
  return value === "granted" || value === "missing" || value === "unknown" || value === "notRequired";
}

function boundedRemoteDesktopIdentity(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 256
    && value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value);
}

function readPreferredSystemLocale(): DesktopSystemLocale {
  try {
    const locale: unknown = ipcRenderer.sendSync(DESKTOP_CHANNELS.preferredSystemLocaleGet);
    return locale === "zh-CN" ? "zh-CN" : "en";
  } catch {
    return "en";
  }
}

function isDesktopApplicationMenuCommand(value: unknown): value is DesktopApplicationMenuCommand {
  return value === "open-about"
    || value === "open-help"
    || value === "new-session"
    || value === "open-settings"
    || value === "open-task-status-settings"
    || value === "check-for-updates"
    || value === "toggle-sidebar"
    || value === "zoom-reset"
    || value === "zoom-in"
    || value === "zoom-out";
}

function isDesktopNotificationSessionId(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 256 &&
    value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value);
}

function isDesktopSessionWindowOpenRequest(value: unknown): value is DesktopSessionWindowOpenRequest {
  return nativeRecord(value)
    && Object.hasOwn(value, "profileId")
    && Object.hasOwn(value, "sessionId")
    && nativeOnlyKeys(value, ["profileId", "sessionId", "messageEventId", "messageId"])
    && isDesktopNotificationSessionId(value["profileId"])
    && isDesktopNotificationSessionId(value["sessionId"])
    && (value["messageEventId"] === undefined || isDesktopNotificationSessionId(value["messageEventId"]))
    && (value["messageId"] === undefined || isDesktopNotificationSessionId(value["messageId"]));
}

function boundedGroupMessageLink(value: unknown): value is string {
  return typeof value === "string" && value.length <= 4096 && /^joko:\/\/partner-group\/[^/?#\\]+\?[^#]+$/u.test(value)
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

function isDesktopPartnerWindowOwner(value: unknown): value is DesktopPartnerWindowOwner {
  const keys = ["kind", "profileId", "serverId", "conversationId"];
  if (exactRecord(value, [...keys, "messageLink"])) {
    if (value["kind"] !== "group" || !boundedGroupMessageLink(value["messageLink"])) return false;
  } else if (!exactRecord(value, keys)) return false;
  return (value["kind"] === "private" || value["kind"] === "group")
    && [value["profileId"], value["serverId"], value["conversationId"]].every(isDesktopNotificationSessionId);
}

function isDesktopExtensionId(value: unknown): value is string {
  return typeof value === "string" && /^extension_[a-f0-9]{32}$/u.test(value);
}

function isDesktopExtensionWindowOwner(value: unknown): value is DesktopExtensionWindowOwner {
  return exactRecord(value, ["extensionId", "profileId", "serverId"]) && isDesktopExtensionId(value["extensionId"])
    && [value["profileId"], value["serverId"]].every(part => typeof part === "string" && part.length > 0 && part.length <= 256
      && part === part.trim() && !/[\u0000-\u001f\u007f]/u.test(part));
}

function isDesktopPageSearchRequest(value: unknown): value is DesktopPageSearchRequest {
  return nativeRecord(value) && nativeKeys(value) === "findNext,forward,requestToken,text" &&
    typeof value["text"] === "string" && value["text"].length >= 1 && value["text"].length <= 4_096 &&
    typeof value["forward"] === "boolean" && typeof value["findNext"] === "boolean" &&
    Number.isSafeInteger(value["requestToken"]) && (value["requestToken"] as number) >= 1;
}

function isDesktopPageSearchStopAction(value: unknown): value is DesktopPageSearchStopAction {
  return value === "clearSelection" || value === "keepSelection" || value === "activateSelection";
}

function parseDesktopPageSearchResult(value: unknown): DesktopPageSearchResult | undefined {
  if (!nativeRecord(value) || nativeKeys(value) !== "activeMatchOrdinal,finalUpdate,matches,requestId,requestToken" ||
    !Number.isSafeInteger(value["requestId"]) || (value["requestId"] as number) < 0 ||
    !Number.isSafeInteger(value["requestToken"]) || (value["requestToken"] as number) < 1 ||
    !Number.isSafeInteger(value["matches"]) || (value["matches"] as number) < 0 ||
    !Number.isSafeInteger(value["activeMatchOrdinal"]) || (value["activeMatchOrdinal"] as number) < 0 ||
    typeof value["finalUpdate"] !== "boolean") return undefined;
  return Object.freeze({
    requestId: value["requestId"] as number,
    requestToken: value["requestToken"] as number,
    matches: value["matches"] as number,
    activeMatchOrdinal: value["activeMatchOrdinal"] as number,
    finalUpdate: value["finalUpdate"]
  });
}

function parseDesktopSafeInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new TypeError("Desktop integer result is invalid.");
  return value as number;
}

const DESKTOP_SESSION_DRAG_GESTURE_PATTERN = /^[a-zA-Z0-9_-]{16,128}$/u;
const DESKTOP_SESSION_DRAG_COLOR_PATTERN = /^(?:#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})|(?:rgba?|hsla?)\([0-9a-z+.,%/\s-]+\))$/iu;

function isDesktopSessionDragGestureId(value: unknown): value is string {
  return typeof value === "string" && DESKTOP_SESSION_DRAG_GESTURE_PATTERN.test(value);
}

function isDesktopSessionDragPreviewRequest(value: unknown): value is DesktopSessionDragPreviewRequest {
  if (!nativeRecord(value)) return false;
  if (Object.hasOwn(value, "partnerWindow")) {
    if (nativeKeys(value) !== "gestureId,hint,label,palette,partnerWindow"
      || !isDesktopPartnerWindowOwner(value["partnerWindow"])) return false;
  } else if (
    !Object.hasOwn(value, "gestureId")
    || !Object.hasOwn(value, "hint")
    || !Object.hasOwn(value, "label")
    || !Object.hasOwn(value, "palette")
    || !Object.hasOwn(value, "profileId")
    || !Object.hasOwn(value, "sessionId")
    || !nativeOnlyKeys(value, ["gestureId", "hint", "label", "palette", "profileId", "sessionId", "messageEventId", "messageId"])
    || !nativeDragText(value["sessionId"], 256)
    || !nativeDragText(value["profileId"], 256)
    || (value["messageEventId"] !== undefined && !nativeDragText(value["messageEventId"], 256))
    || (value["messageId"] !== undefined && !nativeDragText(value["messageId"], 256))
  ) {
    return false;
  }
  if (!isDesktopSessionDragGestureId(value["gestureId"]) ||
    !nativeDragText(value["label"], 160) || !nativeDragText(value["hint"], 160)) return false;
  const palette = value["palette"];
  return nativeRecord(palette) && nativeKeys(palette) === "accent,border,muted,surface,text" &&
    Object.values(palette).every((color) => typeof color === "string" && color.length <= 128 &&
      DESKTOP_SESSION_DRAG_COLOR_PATTERN.test(color.trim()));
}

function nativeDragText(value: unknown, maximum: number): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= maximum && value.trim() === value &&
    !/[\u0000-\u001f\u007f]/u.test(value);
}

const DESKTOP_DEEP_LINK_SETTINGS_SECTIONS: ReadonlySet<string> = new Set([
  "general", "personalization", "providers", "voice", "shortcuts", "taskStatus",
  "import", "connections", "tools", "automation", "about"
] as const satisfies readonly DesktopDeepLinkSettingsSection[]);

function parseDesktopDeepLinkNavigation(value: unknown): DesktopDeepLinkNavigation {
  if (!nativeRecord(value) || typeof value["kind"] !== "string") {
    throw new TypeError("Desktop deep-link navigation is invalid.");
  }
  if (value["kind"] === "projectLink") {
    const link = value["link"];
    if (!exactRecord(value, ["kind", "link"]) || typeof link !== "string" || link.length > 4096
      || !/^joko:\/\/project\/(?:[\w.~-]|%[A-F0-9]{2})+\?server=(?:[\w.~-]|%[A-F0-9]{2})+$/u.test(link)) {
      throw new TypeError("Invalid public project link.");
    }
    return Object.freeze({ kind: "projectLink", link });
  }
  if (value["kind"] === "networkMessageLink") {
    if (!exactRecord(value, ["kind", "link"]) || !boundedGroupMessageLink(value["link"])) throw new TypeError("Invalid group message link.");
    return Object.freeze({ kind: "networkMessageLink", link: value["link"] });
  }
  if (value["kind"] === "groupMessage") {
    const { profileId, serverId, deviceId, connectionGeneration, groupId, messageId, threadRootId, sequence } = value;
    if (Object.keys(value).sort().join(",") !== "connectionGeneration,deviceId,groupId,kind,messageId,profileId,sequence,serverId,threadRootId"
      || !isDesktopNotificationSessionId(profileId) || !isDesktopNotificationSessionId(serverId) || !isDesktopNotificationSessionId(deviceId)
      || typeof connectionGeneration !== "number" || !Number.isSafeInteger(connectionGeneration) || connectionGeneration < 0
      || !isDesktopNotificationSessionId(groupId) || !/^network:[A-Za-z0-9-]+:[A-Za-z0-9-]+$/u.test(groupId)
      || !isDesktopNotificationSessionId(messageId) || (threadRootId !== "" && !isDesktopNotificationSessionId(threadRootId))
      || typeof sequence !== "string" || !/^[1-9][0-9]{0,15}$/u.test(sequence) || !Number.isSafeInteger(Number(sequence))) {
      throw new TypeError("Invalid group message notification destination.");
    }
    return Object.freeze({ kind: "groupMessage", profileId, serverId, deviceId, connectionGeneration, groupId, messageId, threadRootId, sequence });
  }
  if (value['kind'] === 'deviceInvitation') {
    if (nativeKeys(value) !== 'invitation,kind' || typeof value['invitation'] !== 'string'
      || value['invitation'].length > 1800 || !value['invitation'].startsWith('joko://pair#')) throw new TypeError('Invalid device invitation delivery.');
    return Object.freeze({ kind: 'deviceInvitation', invitation: value['invitation'] });
  }
  if (value["kind"] === "session") {
    if (!nativeOnlyKeys(value, ["kind", "sessionId", "profileId", "serverId", "messageId", "messageEventId"]) ||
      !isDesktopNotificationSessionId(value["sessionId"]) ||
      (value["profileId"] !== undefined && !isDesktopNotificationSessionId(value["profileId"])) ||
      (value["serverId"] !== undefined && !isDesktopNotificationSessionId(value["serverId"])) ||
      (value["messageId"] !== undefined && !isDesktopNotificationSessionId(value["messageId"])) ||
      (value["messageEventId"] !== undefined && !isDesktopNotificationSessionId(value["messageEventId"])) ||
      (value["messageEventId"] !== undefined && value["messageId"] === undefined)) {
      throw new TypeError("Desktop task deep-link navigation is invalid.");
    }
    return Object.freeze({
      kind: "session",
      sessionId: value["sessionId"],
      ...(value["profileId"] === undefined ? {} : { profileId: value["profileId"] as string }),
      ...(value["serverId"] === undefined ? {} : { serverId: value["serverId"] as string }),
      ...(value["messageId"] === undefined ? {} : { messageId: value["messageId"] as string }),
      ...(value["messageEventId"] === undefined ? {} : { messageEventId: value["messageEventId"] as string })
    });
  }
  if (value["kind"] === "settings") {
    if (nativeKeys(value) !== "kind,section" || typeof value["section"] !== "string" ||
      !DESKTOP_DEEP_LINK_SETTINGS_SECTIONS.has(value["section"])) {
      throw new TypeError("Desktop settings deep-link navigation is invalid.");
    }
    return Object.freeze({ kind: "settings", section: value["section"] as DesktopDeepLinkSettingsSection });
  }
  if (value["kind"] === "portable") {
    if (nativeKeys(value) === "kind") return Object.freeze({ kind: "portable" });
    const file = value["file"];
    if (nativeKeys(value) !== "file,kind" || !nativeRecord(file) || nativeKeys(file) !== "bytes,mediaType,name" ||
      typeof file["name"] !== "string" || file["name"].length < 1 || file["name"].length > 255 ||
      file["name"].trim() !== file["name"] || /[\u0000-\u001f\u007f/\\]/u.test(file["name"]) ||
      typeof file["mediaType"] !== "string" || file["mediaType"] !== "application/vnd.joko.session" ||
      !(file["bytes"] instanceof Uint8Array) || file["bytes"].byteLength > 256 * 1024 * 1024) {
      throw new TypeError("Desktop portable-task deep-link navigation is invalid.");
    }
    return Object.freeze({
      kind: "portable",
      file: Object.freeze({ name: file["name"], mediaType: file["mediaType"], bytes: file["bytes"] })
    });
  }
  throw new TypeError("Desktop deep-link navigation kind is invalid.");
}

function parseDesktopDeepLinkDelivery(value: unknown): DesktopDeepLinkDelivery {
  if (!nativeRecord(value) || nativeKeys(value) !== "deliveryOccurrence,documentOccurrence,navigation"
    || !isDesktopDeepLinkOccurrence(value["documentOccurrence"])
    || !Number.isSafeInteger(value["deliveryOccurrence"])
    || (value["deliveryOccurrence"] as number) < 1) {
    throw new TypeError("Desktop deep-link delivery is invalid.");
  }
  return Object.freeze({
    documentOccurrence: value["documentOccurrence"],
    deliveryOccurrence: value["deliveryOccurrence"] as number,
    navigation: parseDesktopDeepLinkNavigation(value["navigation"])
  });
}

function parseDesktopDeepLinkAcknowledgement(value: unknown): DesktopDeepLinkAcknowledgement {
  if (!nativeRecord(value) || nativeKeys(value) !== "deliveryOccurrence,documentOccurrence"
    || !isDesktopDeepLinkOccurrence(value["documentOccurrence"])
    || !Number.isSafeInteger(value["deliveryOccurrence"])
    || (value["deliveryOccurrence"] as number) < 1) {
    throw new TypeError("Desktop deep-link acknowledgement is invalid.");
  }
  return Object.freeze({
    documentOccurrence: value["documentOccurrence"],
    deliveryOccurrence: value["deliveryOccurrence"] as number
  });
}

function requireCurrentDesktopDeepLinkDelivery(value: unknown): DesktopDeepLinkDelivery {
  const delivery = parseDesktopDeepLinkDelivery(value);
  if (mainDocumentOccurrence === undefined || delivery.documentOccurrence !== mainDocumentOccurrence) {
    throw new TypeError("Desktop deep-link delivery crossed its Document occurrence.");
  }
  return delivery;
}

function isDesktopDeepLinkOccurrence(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 256
    && value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value);
}

function invokeDesktopAttention(channel: string, key: DesktopAttentionKey): Promise<void> {
  let parsed: DesktopAttentionKey;
  try {
    parsed = parseDesktopAttentionKey(key);
  } catch (error) {
    return Promise.reject(error);
  }
  return ipcRenderer.invoke(channel, mainDocumentOccurrence, parsed);
}

function parseDesktopAttentionKey(value: unknown): DesktopAttentionKey {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Desktop attention key must be an exact object.");
  }
  const candidate = value as Record<string, unknown>;
  if (Object.keys(candidate).sort().join(",") !== "ownerId,sessionId" ||
    !isDesktopNotificationSessionId(candidate["ownerId"]) ||
    !isDesktopNotificationSessionId(candidate["sessionId"])) {
    throw new TypeError("Desktop attention key must contain bounded exact ownerId and sessionId strings.");
  }
  return Object.freeze({ ownerId: candidate["ownerId"], sessionId: candidate["sessionId"] });
}

function parseDesktopNativeTaskStatusSettings(value: unknown): DesktopNativeTaskStatusSettings {
  if (!nativeRecord(value) || nativeKeys(value) !== "display,enabled,layout,sounds" ||
    typeof value["enabled"] !== "boolean" || (value["layout"] !== "compact" && value["layout"] !== "normal")) {
    throw new TypeError("Native task-status settings are invalid.");
  }
  const display = value["display"];
  const parsedDisplay = nativeRecord(display) && nativeKeys(display) === "mode" && display["mode"] === "all"
    ? { mode: "all" as const }
    : nativeRecord(display) && nativeOnlyKeys(display, ["displayBounds", "displayId", "displayIndex", "displayName", "mode"]) &&
      Object.hasOwn(display, "displayId") && Object.hasOwn(display, "mode") && display["mode"] === "display" &&
      typeof display["displayId"] === "number" && Number.isSafeInteger(display["displayId"]) &&
      (display["displayName"] === undefined || typeof display["displayName"] === "string" && display["displayName"].length <= 160) &&
      (display["displayIndex"] === undefined || typeof display["displayIndex"] === "number" &&
        Number.isSafeInteger(display["displayIndex"]) && display["displayIndex"] >= 0)
      ? {
          mode: "display" as const,
          displayId: display["displayId"],
          ...(display["displayName"] === undefined ? {} : { displayName: display["displayName"] }),
          ...(display["displayIndex"] === undefined ? {} : { displayIndex: display["displayIndex"] }),
          ...(display["displayBounds"] === undefined ? {} : { displayBounds: parseNativeDisplayBounds(display["displayBounds"]) })
        }
      : undefined;
  const sounds = value["sounds"];
  if (parsedDisplay === undefined || !nativeRecord(sounds) || nativeKeys(sounds) !== "enabled,sounds" ||
    typeof sounds["enabled"] !== "boolean" || !nativeRecord(sounds["sounds"]) ||
    nativeKeys(sounds["sounds"]) !== "attention,complete,error,select,start") {
    throw new TypeError("Native task-status settings are invalid.");
  }
  const choices = sounds["sounds"];
  return Object.freeze({
    enabled: value["enabled"],
    display: Object.freeze(parsedDisplay),
    layout: value["layout"],
    sounds: Object.freeze({
      enabled: sounds["enabled"],
      sounds: Object.freeze({
        start: parseNativeTaskStatusSoundChoice(choices["start"]),
        attention: parseNativeTaskStatusSoundChoice(choices["attention"]),
        complete: parseNativeTaskStatusSoundChoice(choices["complete"]),
        error: parseNativeTaskStatusSoundChoice(choices["error"]),
        select: parseNativeTaskStatusSoundChoice(choices["select"])
      })
    })
  });
}

const NATIVE_TASK_STATUS_SOUND_IDS = Object.freeze([
  "none", "startup-chime", "ring-chime", "item-found", "gem-collect", "item-fanfare",
  "victory-fanfare", "error-buzz", "secret-chime"
] as const);

function parseNativeTaskStatusSoundChoice(value: unknown): DesktopNativeTaskStatusSoundChoice {
  if (!nativeRecord(value)) throw new TypeError("Native task-status sound choice is invalid.");
  if (nativeKeys(value) === "id,type" && value["type"] === "builtin" && typeof value["id"] === "string" &&
    (NATIVE_TASK_STATUS_SOUND_IDS as readonly string[]).includes(value["id"])) {
    return Object.freeze({ type: "builtin", id: value["id"] as DesktopNativeTaskStatusSoundId });
  }
  if (nativeKeys(value) === "name,path,type" && value["type"] === "custom" &&
    typeof value["path"] === "string" && value["path"].length >= 1 && value["path"].length <= 2048 &&
    value["path"].trim() === value["path"] && !/[\u0000-\u001f\u007f]/u.test(value["path"]) &&
    typeof value["name"] === "string" && value["name"].trim().length >= 1 && value["name"].length <= 256) {
    return Object.freeze({ type: "custom", path: value["path"], name: value["name"].trim() });
  }
  throw new TypeError("Native task-status sound choice is invalid.");
}

function parseNativeTaskStatusSoundFileSelection(value: unknown): DesktopNativeTaskStatusSoundFileSelection {
  if (!nativeRecord(value) || nativeKeys(value) !== "name,path" ||
    (value["path"] !== null && (typeof value["path"] !== "string" || value["path"].length < 1 || value["path"].length > 2048)) ||
    (value["name"] !== null && (typeof value["name"] !== "string" || value["name"].trim().length < 1 || value["name"].length > 256)) ||
    (value["path"] === null) !== (value["name"] === null)) {
    throw new TypeError("Native task-status sound-file selection is invalid.");
  }
  return Object.freeze({ path: value["path"], name: value["name"] });
}

function parseNativeDisplayBounds(value: unknown): DesktopNativeTaskStatusDisplay["bounds"] {
  if (!nativeRecord(value) || nativeKeys(value) !== "height,width,x,y") {
    throw new TypeError("Native task-status display bounds are invalid.");
  }
  const coordinates = [value["x"], value["y"], value["width"], value["height"]];
  if (!coordinates.every((coordinate) => typeof coordinate === "number" && Number.isSafeInteger(coordinate)) ||
    (value["width"] as number) <= 0 || (value["height"] as number) <= 0) {
    throw new TypeError("Native task-status display bounds are invalid.");
  }
  return Object.freeze({
    x: value["x"] as number,
    y: value["y"] as number,
    width: value["width"] as number,
    height: value["height"] as number
  });
}

function parseDesktopNativeTaskStatusDisplays(value: unknown): readonly DesktopNativeTaskStatusDisplay[] {
  if (!Array.isArray(value) || value.length > 32) throw new TypeError("Native task-status displays are invalid.");
  return Object.freeze(value.map((entry) => {
    if (!nativeRecord(entry) || nativeKeys(entry) !== "bounds,id,name,primary" ||
      typeof entry["id"] !== "number" || !Number.isSafeInteger(entry["id"]) ||
      typeof entry["name"] !== "string" || entry["name"].length < 1 || entry["name"].length > 160 ||
      typeof entry["primary"] !== "boolean" || !nativeRecord(entry["bounds"]) ||
      nativeKeys(entry["bounds"]) !== "height,width,x,y") {
      throw new TypeError("Native task-status display is invalid.");
    }
    const bounds = entry["bounds"];
    const coordinates = [bounds["x"], bounds["y"], bounds["width"], bounds["height"]];
    if (!coordinates.every((coordinate) => typeof coordinate === "number" && Number.isSafeInteger(coordinate)) ||
      (bounds["width"] as number) <= 0 || (bounds["height"] as number) <= 0) {
      throw new TypeError("Native task-status display bounds are invalid.");
    }
    return Object.freeze({
      id: entry["id"], name: entry["name"], primary: entry["primary"],
      bounds: Object.freeze({
        x: bounds["x"] as number, y: bounds["y"] as number,
        width: bounds["width"] as number, height: bounds["height"] as number
      })
    });
  }));
}

function parseDesktopNativeTaskStatusSnapshot(value: unknown): DesktopNativeTaskStatusSnapshot {
  return nativeTaskStatusContract.parseSnapshot(value);
}

function parseNativeTaskStatusVisibleSessionIds(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length > 8) {
    throw new TypeError("Native task-status visible task identities are invalid.");
  }
  const seen = new Set<string>();
  const sessionIds = value.map((sessionId) => {
    if (!nativeIdentity(sessionId, 1024) || seen.has(sessionId)) {
      throw new TypeError("Native task-status visible task identities are invalid.");
    }
    seen.add(sessionId);
    return sessionId;
  });
  return Object.freeze(sessionIds);
}

function parseDesktopNativeTaskStatusAction(value: unknown): DesktopNativeTaskStatusAction | undefined {
  if (!nativeRecord(value) || !nativeIdentity(value["sessionId"], 1024)) return undefined;
  if (value["kind"] === "completion" && nativeKeys(value) === "action,entryToken,kind,sessionId"
    && (value["action"] === "archive" || value["action"] === "markRead") && nativeIdentity(value["entryToken"], 2048)) {
    return Object.freeze({ kind: "completion", action: value["action"], sessionId: value["sessionId"], entryToken: value["entryToken"] });
  }
  if (value["kind"] === "focus" && ["kind,sessionId", "entryToken,kind,sessionId"].includes(nativeKeys(value))
    && (value["entryToken"] === undefined || nativeIdentity(value["entryToken"], 2048))) {
    return Object.freeze({ kind: "focus", sessionId: value["sessionId"], ...(value["entryToken"] === undefined ? {} : { entryToken: value["entryToken"] }) });
  }
  if (value["kind"] !== "permission" || nativeKeys(value) !== "decision,generation,interactionId,kind,sessionId" ||
    !nativeIdentity(value["interactionId"]) || !nativeDecimal(value["generation"]) ||
    (value["decision"] !== "allow" && value["decision"] !== "allowForSession" && value["decision"] !== "deny")) {
    return undefined;
  }
  return Object.freeze({
    kind: "permission", sessionId: value["sessionId"], interactionId: value["interactionId"],
    generation: value["generation"], decision: value["decision"]
  });
}

function nativeRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nativeKeys(value: Record<string, unknown>): string {
  return Object.keys(value).sort().join(",");
}

function nativeOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  const keys = new Set(allowed);
  return Object.keys(value).every((key) => keys.has(key));
}

function nativeIdentity(value: unknown, maximum = 256): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= maximum && value.trim() === value &&
    !/[\u0000-\u001f\u007f]/u.test(value);
}

function nativeDecimal(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 64 && /^(?:0|[1-9][0-9]*)$/u.test(value);
}

function nativeTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseDesktopSessionWindowOpenResult(value: unknown): DesktopSessionWindowOpenResult {
  if (!nativeRecord(value) || nativeKeys(value) !== "opened" || value["opened"] !== true) {
    throw new TypeError("Task window result is invalid.");
  }
  return Object.freeze({ opened: true });
}

function parseDesktopSessionWindowDropResult(value: unknown): DesktopSessionWindowDropResult {
  if (!nativeRecord(value) || nativeKeys(value) !== "opened" || typeof value["opened"] !== "boolean") {
    throw new TypeError("Task window drop result is invalid.");
  }
  return Object.freeze({ opened: value["opened"] });
}

function parseDesktopRuntimeProcessMonitorOpenResult(value: unknown): DesktopRuntimeProcessMonitorOpenResult {
  if (!runtimeProcessRecord(value, ["version", "focusedExisting"]) || value["version"] !== 1 ||
    typeof value["focusedExisting"] !== "boolean") {
    throw new TypeError("Runtime process monitor result is invalid.");
  }
  return Object.freeze({ version: 1, focusedExisting: value["focusedExisting"] });
}

function parseDesktopRuntimeProcessSample(value: unknown): DesktopRuntimeProcessSample {
  if (!runtimeProcessRecord(value, ["version", "capturedAt", "processes"]) || value["version"] !== 1 ||
    !Number.isSafeInteger(value["capturedAt"]) || (value["capturedAt"] as number) < 0 ||
    !Array.isArray(value["processes"]) || value["processes"].length > 512) {
    throw new TypeError("Desktop runtime process sample is invalid.");
  }
  const processes = value["processes"].map((process) => {
    if (!runtimeProcessRecord(process, ["role", "pid", "label", "cpuPercent", "memoryKb", "processCount"]) ||
      (process["role"] !== "main" && process["role"] !== "renderer" && process["role"] !== "gpu" && process["role"] !== "utility") ||
      !runtimeProcessPositiveInteger(process["pid"]) ||
      !(process["label"] === null || runtimeProcessBoundedText(process["label"], 512)) ||
      typeof process["cpuPercent"] !== "number" || !Number.isFinite(process["cpuPercent"]) || process["cpuPercent"] < 0 ||
      !Number.isSafeInteger(process["memoryKb"]) || (process["memoryKb"] as number) < 0 || process["processCount"] !== 1) {
      throw new TypeError("Desktop runtime process metric is invalid.");
    }
    return Object.freeze({
      role: process["role"], pid: process["pid"], label: process["label"], cpuPercent: process["cpuPercent"],
      memoryKb: process["memoryKb"] as number, processCount: 1 as const
    });
  });
  if (new Set(processes.map((process) => process.pid)).size !== processes.length) {
    throw new TypeError("Desktop runtime process identities must be unique.");
  }
  return Object.freeze({
    version: 1,
    capturedAt: value["capturedAt"] as number,
    processes: Object.freeze(processes)
  });
}

function parseDesktopRuntimeProcessMonitorOwner(value: unknown): DesktopRuntimeProcessMonitorOwner {
  if (!runtimeProcessRecord(value, ["version", "profileId", "serverId", "connectionGeneration", "snapshotGeneration"]) ||
    value["version"] !== 1 || !runtimeProcessIdentity(value["profileId"]) || !runtimeProcessIdentity(value["serverId"]) ||
    !runtimeProcessSafeGeneration(value["connectionGeneration"]) || !runtimeProcessUint64Generation(value["snapshotGeneration"])) {
    throw new TypeError("Runtime process monitor owner is invalid.");
  }
  return Object.freeze({
    version: 1,
    profileId: value["profileId"],
    serverId: value["serverId"],
    connectionGeneration: value["connectionGeneration"],
    snapshotGeneration: value["snapshotGeneration"]
  });
}

function parseDesktopRuntimeProcessMonitorRequest(value: unknown): DesktopRuntimeProcessMonitorRequest {
  if (!runtimeProcessRecord(value, ["version", "requestId", "owner", "action"]) || value["version"] !== 1 ||
    !runtimeProcessUuid(value["requestId"])) throw new TypeError("Runtime process monitor request is invalid.");
  const owner = parseDesktopRuntimeProcessMonitorOwner(value["owner"]);
  const action = value["action"];
  if (runtimeProcessRecord(action, ["kind"]) && action["kind"] === "refresh") {
    return Object.freeze({ version: 1, requestId: value["requestId"], owner, action: Object.freeze({ kind: "refresh" }) });
  }
  if (runtimeProcessRecord(action, ["kind", "backendGeneration", "process"]) && action["kind"] === "terminate" &&
    runtimeProcessSafeGeneration(action["backendGeneration"])) {
    const process = parseRuntimeProcess(action["process"]);
    if (process.role !== "task-host" || !process.terminable || process.processInstanceId === undefined) {
      throw new TypeError("Runtime process monitor termination fence is invalid.");
    }
    return Object.freeze({
      version: 1,
      requestId: value["requestId"],
      owner,
      action: Object.freeze({
        kind: "terminate",
        backendGeneration: action["backendGeneration"],
        process
      })
    });
  }
  throw new TypeError("Runtime process monitor action is invalid.");
}

function parseDesktopRuntimeProcessMonitorResponse(value: unknown): DesktopRuntimeProcessMonitorResponse {
  if (!runtimeProcessRecord(value, ["version", "requestId", "owner", "result"]) || value["version"] !== 1 ||
    !runtimeProcessUuid(value["requestId"])) throw new TypeError("Runtime process monitor response is invalid.");
  const owner = parseDesktopRuntimeProcessMonitorOwner(value["owner"]);
  const result = value["result"];
  if (runtimeProcessRecord(result, ["kind"]) && result["kind"] === "terminated") {
    return Object.freeze({ version: 1, requestId: value["requestId"], owner, result: Object.freeze({ kind: "terminated" }) });
  }
  if (runtimeProcessRecord(result, ["kind", "message"]) && result["kind"] === "error" &&
    runtimeProcessBoundedText(result["message"], 2_048)) {
    return Object.freeze({
      version: 1,
      requestId: value["requestId"],
      owner,
      result: Object.freeze({ kind: "error", message: result["message"] })
    });
  }
  if (!runtimeProcessRecord(result, ["kind", "locale", "backends", "sessions"]) || result["kind"] !== "snapshot" ||
    (result["locale"] !== "en" && result["locale"] !== "zh-CN" && result["locale"] !== "en-XA") ||
    !Array.isArray(result["backends"]) || result["backends"].length > 128 ||
    !Array.isArray(result["sessions"]) || result["sessions"].length > 4_096) {
    throw new TypeError("Runtime process monitor snapshot is invalid.");
  }
  const backends = result["backends"].map(parseRuntimeProcessBackend);
  const sessions = result["sessions"].map(parseRuntimeProcessSession);
  const backendIds = new Set(backends.map((backend) => backend.backendId));
  const sessionKeys = new Set(sessions.map((session) => `${session.backendId}\u0000${session.sessionId}`));
  if (backendIds.size !== backends.length || sessionKeys.size !== sessions.length ||
    sessions.some((session) => !backendIds.has(session.backendId)) ||
    backends.some((backend) => backend.state === "ready" && backend.processes.some((process) =>
      process.backendId !== backend.backendId || (process.role === "task-host" &&
        !sessionKeys.has(`${process.backendId}\u0000${process.sessionId}`))))) {
    throw new TypeError("Runtime process monitor snapshot ownership is invalid.");
  }
  return Object.freeze({
    version: 1,
    requestId: value["requestId"],
    owner,
    result: Object.freeze({
      kind: "snapshot",
      locale: result["locale"],
      backends: Object.freeze(backends),
      sessions: Object.freeze(sessions)
    })
  });
}

function parseRuntimeProcessBackend(value: unknown): DesktopRuntimeProcessMonitorBackend {
  if (runtimeProcessRecord(value, ["backendId", "backendGeneration", "backendName", "usageSupported", "terminateSupported", "state", "capturedAt", "processes"]) &&
    runtimeProcessIdentity(value["backendId"]) && runtimeProcessSafeGeneration(value["backendGeneration"]) && runtimeProcessDisplayText(value["backendName"]) &&
    typeof value["usageSupported"] === "boolean" && typeof value["terminateSupported"] === "boolean" && value["state"] === "ready" &&
    Number.isSafeInteger(value["capturedAt"]) && (value["capturedAt"] as number) >= 0 &&
    Array.isArray(value["processes"]) && value["processes"].length <= 512) {
    return Object.freeze({
      backendId: value["backendId"], backendGeneration: value["backendGeneration"], backendName: value["backendName"], usageSupported: value["usageSupported"],
      terminateSupported: value["terminateSupported"], state: "ready", capturedAt: value["capturedAt"] as number,
      processes: Object.freeze(value["processes"].map(parseRuntimeProcess))
    });
  }
  if (runtimeProcessRecord(value, ["backendId", "backendGeneration", "backendName", "usageSupported", "terminateSupported", "state", "error"]) &&
    runtimeProcessIdentity(value["backendId"]) && runtimeProcessSafeGeneration(value["backendGeneration"]) && runtimeProcessDisplayText(value["backendName"]) &&
    typeof value["usageSupported"] === "boolean" && typeof value["terminateSupported"] === "boolean" && value["state"] === "error" &&
    runtimeProcessBoundedText(value["error"], 2_048)) {
    return Object.freeze({
      backendId: value["backendId"], backendGeneration: value["backendGeneration"], backendName: value["backendName"], usageSupported: value["usageSupported"],
      terminateSupported: value["terminateSupported"], state: "error", error: value["error"]
    });
  }
  throw new TypeError("Runtime process monitor Backend is invalid.");
}

function parseRuntimeProcessSession(value: unknown): DesktopRuntimeProcessMonitorSession {
  if (!runtimeProcessRecord(value, ["sessionId", "backendId", "sessionName", "generation"]) ||
    !runtimeProcessIdentity(value["sessionId"]) || !runtimeProcessIdentity(value["backendId"]) ||
    !runtimeProcessDisplayText(value["sessionName"]) || !runtimeProcessUint64Generation(value["generation"])) {
    throw new TypeError("Runtime process monitor Session is invalid.");
  }
  return Object.freeze({ sessionId: value["sessionId"], backendId: value["backendId"], sessionName: value["sessionName"], generation: value["generation"] });
}

function parseRuntimeProcess(value: unknown): DesktopRuntimeProcessMonitorProcess {
  const base = ["backendId", "role", "pid", "cpuPercent", "memoryKb", "processCount", "terminable"];
  if (!runtimeProcessRecord(value, base) || value["role"] !== "control-plane" || value["terminable"] !== false ||
    !runtimeProcessIdentity(value["backendId"]) || !runtimeProcessPositiveInteger(value["pid"]) ||
    typeof value["cpuPercent"] !== "number" || !Number.isFinite(value["cpuPercent"]) || value["cpuPercent"] < 0 ||
    !Number.isSafeInteger(value["memoryKb"]) || (value["memoryKb"] as number) < 0 ||
    !runtimeProcessPositiveInteger(value["processCount"])) {
    const task = [...base, "sessionId", "generation"];
    const hasInstance = runtimeProcessRecord(value, [...task, "processInstanceId"]);
    if ((!hasInstance && !runtimeProcessRecord(value, task)) || value["role"] !== "task-host" ||
      !runtimeProcessIdentity(value["backendId"]) || !runtimeProcessIdentity(value["sessionId"]) ||
      !runtimeProcessPositiveInteger(value["generation"]) || !runtimeProcessPositiveInteger(value["pid"]) ||
      typeof value["cpuPercent"] !== "number" || !Number.isFinite(value["cpuPercent"]) || value["cpuPercent"] < 0 ||
      !Number.isSafeInteger(value["memoryKb"]) || (value["memoryKb"] as number) < 0 ||
      !runtimeProcessPositiveInteger(value["processCount"]) || typeof value["terminable"] !== "boolean" ||
      value["terminable"] !== hasInstance || (hasInstance && !runtimeProcessUuid(value["processInstanceId"]))) {
      throw new TypeError("Runtime process monitor process is invalid.");
    }
    return Object.freeze({
      backendId: value["backendId"], role: "task-host", sessionId: value["sessionId"], generation: value["generation"], pid: value["pid"],
      cpuPercent: value["cpuPercent"], memoryKb: value["memoryKb"] as number, processCount: value["processCount"],
      terminable: value["terminable"], ...(hasInstance ? { processInstanceId: value["processInstanceId"] as string } : {})
    });
  }
  return Object.freeze({
    backendId: value["backendId"], role: "control-plane", pid: value["pid"],
    cpuPercent: value["cpuPercent"], memoryKb: value["memoryKb"] as number, processCount: value["processCount"],
    terminable: false
  });
}

function runtimeProcessRecord(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function runtimeProcessIdentity(value: unknown): value is string {
  return runtimeProcessBoundedText(value, 512);
}

function runtimeProcessDisplayText(value: unknown): value is string {
  return typeof value === "string" && value.length <= 512 && !/[\u0000\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value);
}

function runtimeProcessBoundedText(value: unknown, maximum: number): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= maximum && value.trim() === value &&
    !/[\u0000-\u001f\u007f]/u.test(value);
}

function runtimeProcessSafeGeneration(value: unknown): value is string {
  return typeof value === "string" && /^[1-9][0-9]{0,15}$/u.test(value) && BigInt(value) <= BigInt(Number.MAX_SAFE_INTEGER);
}

function runtimeProcessUint64Generation(value: unknown): value is string {
  return typeof value === "string" && /^[1-9][0-9]{0,19}$/u.test(value) &&
    BigInt(value) <= 18_446_744_073_709_551_615n;
}

function runtimeProcessUuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value);
}

function runtimeProcessPositiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function parseDesktopKeepAwakeSettings(value: unknown): DesktopKeepAwakeSettings {
  if (typeof value !== "object" || value === null || Array.isArray(value) ||
    Object.keys(value).join(",") !== "enabled" ||
    typeof (value as Record<string, unknown>)["enabled"] !== "boolean") {
    throw new TypeError("Desktop keep-awake settings are invalid.");
  }
  return Object.freeze({ enabled: (value as { readonly enabled: boolean }).enabled });
}

function parseDesktopLoginItemState(value: unknown): DesktopLoginItemState {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError("Login startup state is invalid.");
  const entry = value as Record<string, unknown>;
  if (typeof entry["available"] !== "boolean" || typeof entry["enabled"] !== "boolean" || typeof entry["requiresApproval"] !== "boolean"
    || Object.keys(entry).sort().join(",") !== (entry["available"] ? "available,enabled,requiresApproval" : "available,enabled,requiresApproval,unavailableReason")
    || !entry["available"] && (entry["enabled"] || entry["requiresApproval"] || !["platform", "development"].includes(entry["unavailableReason"] as string))) {
    throw new TypeError("Login startup state is invalid.");
  }
  return Object.freeze({ available: entry["available"], enabled: entry["enabled"], requiresApproval: entry["requiresApproval"],
    ...(!entry["available"] ? { unavailableReason: entry["unavailableReason"] as "platform" | "development" } : {}) });
}

function requireDesktopWallpaperRevision(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new TypeError("Wallpaper revision is invalid.");
  return value as number;
}

function wallpaperEffects(entry: Record<string, unknown>) {
  const { visibility, blur, motion, appIcon } = entry;
  if (Object.hasOwn(entry, "appIcon") && appIcon !== "default" && appIcon !== "night" && appIcon !== "mark"
    && appIcon !== "portrait") throw new TypeError("Invalid Dock icon.");
  if (Object.hasOwn(entry, "motion") && motion !== "static" && motion !== "dynamic") throw new TypeError("Wallpaper motion is invalid.");
  if (Object.hasOwn(entry, "visibility") && visibility !== null && (typeof visibility !== "number" || !Number.isFinite(visibility)
    || visibility < 0 || visibility > 1 || Math.abs(visibility * 100 - Math.round(visibility * 100)) > 1e-7)) {
    throw new TypeError("Wallpaper visibility is invalid.");
  }
  if (Object.hasOwn(entry, "blur") && blur !== null && (typeof blur !== "number" || !Number.isInteger(blur) || blur < 0 || blur > 20)) {
    throw new TypeError("Wallpaper blur is invalid.");
  }
  return {
    ...(Object.hasOwn(entry, "appIcon") && { appIcon: appIcon as NonNullable<DesktopWallpaperSettings["appIcon"]> }),
    ...(Object.hasOwn(entry, "motion") && { motion: motion as "static" | "dynamic" }),
    ...(Object.hasOwn(entry, "visibility") && { visibility: visibility as number | null }),
    ...(Object.hasOwn(entry, "blur") && { blur: blur as number | null })
  };
}

function parseDesktopWallpaperSettingsChange(value: unknown): DesktopWallpaperSettingsChange {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError("Wallpaper change is invalid.");
  const entry = value as Record<string, unknown>;
  if (!Object.hasOwn(entry, "expectedRevision") || Object.keys(entry).some(key =>
    !["expectedRevision", "mode", "maskOpacity", "visibility", "blur", "motion", "appIcon", "pluginMedia"].includes(key))) throw new TypeError("Wallpaper change is invalid.");
  const expectedRevision = requireDesktopWallpaperRevision(entry["expectedRevision"]);
  if (Object.hasOwn(entry, "mode") && !wallpaperContract.isWallpaperMode(entry["mode"])) throw new TypeError("Wallpaper mode is invalid.");
  const maskOpacity = entry["maskOpacity"];
  if (Object.hasOwn(entry, "maskOpacity") && (typeof maskOpacity !== "number" || !Number.isFinite(maskOpacity)
    || maskOpacity < 0 || maskOpacity > 1 || Math.abs(maskOpacity * 20 - Math.round(maskOpacity * 20)) > 1e-7)) {
    throw new TypeError("Wallpaper mask opacity is invalid.");
  }
  return Object.freeze({
    expectedRevision,
    ...(Object.hasOwn(entry, "pluginMedia") && { pluginMedia: wallpaperContract.parsePluginWallpaperInput(entry["pluginMedia"]) }),
    ...(Object.hasOwn(entry, "mode") ? { mode: entry["mode"] as DesktopWallpaperSettings["mode"] } : {}),
    ...(Object.hasOwn(entry, "maskOpacity") ? { maskOpacity: maskOpacity as number } : {}),
    ...wallpaperEffects(entry)
  });
}

function parseDesktopWallpaperSettings(value: unknown): DesktopWallpaperSettings {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError("Wallpaper settings are invalid.");
  const entry = value as Record<string, unknown>;
  if (Object.keys(entry).filter(key => key !== "visibility" && key !== "blur" && key !== "motion" && key !== "appIcon" && key !== "playlist" && key !== "plugin").sort().join(",") !== "customImage,maskOpacity,mode,revision,version" || entry["version"] !== 1
    || !wallpaperContract.isWallpaperMode(entry["mode"])) throw new TypeError("Wallpaper settings are invalid.");
  const revision = requireDesktopWallpaperRevision(entry["revision"]);
  const maskOpacity = entry["maskOpacity"];
  if (typeof maskOpacity !== "number" || !Number.isFinite(maskOpacity) || maskOpacity < 0 || maskOpacity > 1
    || Math.abs(maskOpacity * 20 - Math.round(maskOpacity * 20)) > 1e-7) throw new TypeError("Wallpaper settings are invalid.");
  let customImage: DesktopWallpaperSettings["customImage"] = null;
  const image = entry["customImage"];
  if (image !== null) {
    if (typeof image !== "object" || Array.isArray(image)) throw new TypeError("Wallpaper image is invalid.");
    const fields = image as Record<string, unknown>;
    if (Object.keys(fields).sort().join(",") !== (fields["video"] === true ? "height,id,url,video,width" : "height,id,url,width") || typeof fields["id"] !== "string"
      || !/^[a-f0-9]{64}$/u.test(fields["id"]) || fields["url"] !== (fields["video"] === true ? `joko-wallpaper://video/${fields["id"]}.mp4` : `joko-wallpaper://image/${fields["id"]}.webp`)
      || !Number.isSafeInteger(fields["width"]) || (fields["width"] as number) < 1 || (fields["width"] as number) > (fields["video"] ? 8192 : 3840)
      || !Number.isSafeInteger(fields["height"]) || (fields["height"] as number) < 1 || (fields["height"] as number) > (fields["video"] ? 8192 : 3840)) {
      throw new TypeError("Wallpaper image is invalid.");
    }
    customImage = Object.freeze({ ...(fields["video"] === true && { video: true as const }), id: fields["id"], url: fields["url"] as string, width: fields["width"] as number, height: fields["height"] as number });
  }
  if (Object.hasOwn(entry, "plugin") && entry["mode"] !== "custom") throw new TypeError("Invalid plugin wallpaper.");
  if (entry["mode"] === "custom" && customImage === null) throw new TypeError("Wallpaper image is unavailable.");
  return Object.freeze({ version: 1, revision, mode: entry["mode"], maskOpacity, customImage, ...wallpaperEffects(entry),
    ...(Object.hasOwn(entry, "plugin") && { plugin: wallpaperContract.parsePluginWallpaperOwner(entry["plugin"]) }),
    ...(Object.hasOwn(entry, "playlist") && { playlist: wallpaperContract.parseWallpaperPlaylist(entry.playlist) }) });
}

function parseDesktopWallpaperImportResult(value: unknown): DesktopWallpaperImportResult {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError("Wallpaper import result is invalid.");
  const entry = value as Record<string, unknown>;
  if (entry["cancelled"] === true && Object.keys(entry).join(",") === "cancelled") return Object.freeze({ cancelled: true });
  if (entry["cancelled"] === false && Object.keys(entry).sort().join(",") === "cancelled,settings") {
    return Object.freeze({ cancelled: false, settings: parseDesktopWallpaperSettings(entry["settings"]) });
  }
  throw new TypeError("Wallpaper import result is invalid.");
}

function parseDesktopMainWindowCloseSettings(value: unknown): DesktopMainWindowCloseSettings {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError("Main-window close settings are invalid.");
  const entry = value as Record<string, unknown>;
  if (Object.keys(entry).sort().join(",") !== "behavior,revision" ||
    !Number.isSafeInteger(entry["revision"]) || (entry["revision"] as number) < 0 ||
    !(entry["behavior"] === null ||
      ((process.platform === "win32" || process.platform === "linux") &&
       (entry["behavior"] === "quit" || entry["behavior"] === (process.platform === "win32" ? "tray" : "minimize"))))) {
    throw new TypeError("Main-window close settings are invalid.");
  }
  return Object.freeze({ behavior: entry["behavior"] as DesktopMainWindowCloseSettings["behavior"], revision: entry["revision"] as number });
}

function parseDesktopSessionWindowContext(value: unknown): DesktopSessionWindowContext {
  if (!nativeRecord(value) || nativeKeys(value) !== "draftSlot,profileId,sessionId"
    || !isDesktopNotificationSessionId(value["profileId"]) || !isDesktopNotificationSessionId(value["sessionId"])
    || !Number.isSafeInteger(value["draftSlot"]) || (value["draftSlot"] as number) < 0) {
    throw new TypeError("Task window context result is invalid.");
  }
  return Object.freeze({ profileId: value["profileId"], sessionId: value["sessionId"], draftSlot: value["draftSlot"] as number });
}

function parseDesktopExtensionWindowOpenResult(value: unknown): DesktopExtensionWindowOpenResult {
  if (typeof value !== "object" || value === null || Array.isArray(value) ||
    Object.keys(value).join(",") !== "focusedExisting" ||
    typeof (value as Record<string, unknown>)["focusedExisting"] !== "boolean") {
    throw new TypeError("Extension window result is invalid.");
  }
  return Object.freeze({ focusedExisting: (value as DesktopExtensionWindowOpenResult).focusedExisting });
}

function parseDesktopExtensionLibraryLocationSelection(value: unknown): DesktopExtensionLibraryLocationSelection {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Extension Library location selection is invalid.");
  }
  const record = value as Record<string, unknown>;
  if (record["cancelled"] === true && Object.keys(record).join(",") === "cancelled") {
    return Object.freeze({ cancelled: true });
  }
  if (record["cancelled"] !== false || Object.keys(record).sort().join(",") !== "cancelled,path"
    || typeof record["path"] !== "string" || record["path"].length === 0 || record["path"].length > 32_768
    || record["path"].trim() !== record["path"] || record["path"].includes("\0")) {
    throw new TypeError("Extension Library location selection is invalid.");
  }
  return Object.freeze({ cancelled: false, path: record["path"] });
}

function isProjectDirectoryRequest(value: unknown): value is DesktopProjectDirectoryRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return Object.keys(record).sort().join(",") === "deviceId,origin,profileId,serverId"
    && [record["profileId"], record["deviceId"], record["serverId"], record["origin"]].every((item) =>
      typeof item === "string" && item.length > 0 && item.length <= 2048
      && item.trim() === item && !/[\u0000-\u001f\u007f]/u.test(item));
}

function parseDesktopProjectDirectorySelection(value: unknown): DesktopProjectDirectorySelection {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Project directory selection is invalid.");
  }
  const record = value as Record<string, unknown>;
  if (record["cancelled"] === true && Object.keys(record).join(",") === "cancelled") {
    return Object.freeze({ cancelled: true });
  }
  if (record["cancelled"] !== false || Object.keys(record).sort().join(",") !== "cancelled,path"
    || typeof record["path"] !== "string" || record["path"].length === 0 || record["path"].length > 32_768
    || (process.platform === "win32" || !record["path"].startsWith("/")) && record["path"].trim() !== record["path"]
    || /[\u0000-\u001f\u007f]/u.test(record["path"])) {
    throw new TypeError("Project directory selection is invalid.");
  }
  return Object.freeze({ cancelled: false, path: record["path"] });
}

const EXTENSION_LIBRARY_SAVE_TICKET = /^extension_library_save_[a-f0-9]{32}$/u;
const EXTENSION_LIBRARY_PATH_SEGMENT = /^[A-Za-z0-9_@][A-Za-z0-9_@.+ -]*$/u;
const EXTENSION_LIBRARY_WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;
const EXTENSION_LIBRARY_SQLITE_SIDECAR = /\.sqlite-(?:wal|shm|journal)$/iu;

function isDesktopExtensionLibraryRevealRequest(value: unknown): value is DesktopExtensionLibraryRevealRequest {
  if (!exactRecord(value, ["extensionId", "root", "path"])) return false;
  return isDesktopExtensionId(value["extensionId"]) && isBoundedHostPath(value["root"])
    && isPortableExtensionLibraryPath(value["path"]);
}

function isDesktopExtensionLibraryBeginSaveRequest(value: unknown): value is DesktopExtensionLibraryBeginSaveRequest {
  if (!exactRecord(value, ["extensionId", "name"])) return false;
  const name = value["name"];
  return isDesktopExtensionId(value["extensionId"]) && typeof name === "string" && name.length >= 1 && name.length <= 255
    && name === name.trim() && !/[\u0000-\u001f\u007f<>:"\/\\|?*]/u.test(name)
    && !name.startsWith(".") && !name.endsWith(".") && !name.endsWith(" ")
    && !EXTENSION_LIBRARY_WINDOWS_RESERVED.test(name);
}

function isDesktopExtensionLibraryCommitSaveRequest(value: unknown): value is DesktopExtensionLibraryCommitSaveRequest {
  const keys = ["extensionId", "ticketId", "totalBytes"];
  if (!(exactRecord(value, keys) || exactRecord(value, [...keys, "localRoot"]))) return false;
  return isDesktopExtensionId(value["extensionId"])
    && typeof value["ticketId"] === "string" && EXTENSION_LIBRARY_SAVE_TICKET.test(value["ticketId"])
    && typeof value["totalBytes"] === "number" && Number.isSafeInteger(value["totalBytes"])
    && value["totalBytes"] >= 0 && value["totalBytes"] <= 8 * 1024 * 1024 * 1024
    && (value["localRoot"] === undefined || isBoundedHostPath(value["localRoot"]));
}

function commitExtensionLibrarySave(request: DesktopExtensionLibraryCommitSaveRequest, source: DesktopExtensionLibrarySaveSource): Promise<number> {
  return new Promise((resolve, reject) => {
    const { port1, port2 } = new MessageChannel();
    let sourceError: unknown;
    let closed = false;
    const close = () => { closed = true; port1.close(); };
    const fail = () => { close(); reject(sourceError ?? new Error("Extension Library save failed.")); };
    port1.addEventListener("close", fail, { once: true });
    port1.addEventListener("message", (event) => {
      const { data } = event as Event & { readonly data: unknown };
      if (data === "failed") { fail(); return; }
      if (exactRecord(data, ["bytes"])) {
        if (data["bytes"] !== request.totalBytes) { fail(); return; }
        close();
        resolve(request.totalBytes);
        return;
      }
      void (async () => {
        if (exactRecord(data, ["kind"]) && data["kind"] === "verify") {
          await source.verify();
          if (!closed) port1.postMessage("verified");
          return;
        }
        if (!exactRecord(data, ["kind", "offset", "length"]) || data["kind"] !== "read"
          || typeof data["offset"] !== "number" || !Number.isSafeInteger(data["offset"]) || data["offset"] < 0
          || typeof data["length"] !== "number" || !Number.isSafeInteger(data["length"]) || data["length"] < 1
          || data["length"] > 1024 * 1024 || data["offset"] + data["length"] > request.totalBytes) {
          throw new Error("Extension Library save chunk request is invalid.");
        }
        const bytes = await source.read(data["offset"], data["length"]);
        if (!(bytes instanceof Uint8Array) || bytes.byteLength !== data["length"]) throw new Error("Extension Library save chunk is invalid.");
        if (!closed) port1.postMessage({ offset: data["offset"], bytes });
      })().catch((error: unknown) => {
        sourceError = error;
        try { if (!closed) port1.postMessage("failed"); } catch { fail(); }
      });
    });
    port1.start();
    try { ipcRenderer.postMessage(DESKTOP_CHANNELS.extensionLibraryCommitSave, request, [port2]); }
    catch (error) { sourceError = error; port2.close(); fail(); }
  });
}

const EXTENSION_LIBRARY_CLIPBOARD_MAXIMUM_BYTES = 20_000_000 satisfies typeof import("@joko/contracts").EXTENSION_LIBRARY_CLIPBOARD_MAXIMUM_BYTES;

function isDesktopExtensionLibraryClipboardRequest(value: unknown): value is DesktopExtensionLibraryClipboardRequest {
  if (!exactRecord(value, ["extensionId", "bytes"]) || !isDesktopExtensionId(value["extensionId"])
    || !(value["bytes"] instanceof Uint8Array) || value["bytes"].byteLength < 8
    || value["bytes"].byteLength > EXTENSION_LIBRARY_CLIPBOARD_MAXIMUM_BYTES) return false;
  const bytes = value["bytes"];
  return bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
}

function parseDesktopExtensionLibrarySaveSelection(value: unknown): DesktopExtensionLibrarySaveSelection {
  if (exactRecord(value, ["cancelled"]) && value["cancelled"] === true) return Object.freeze({ cancelled: true });
  if (exactRecord(value, ["cancelled", "ticketId"]) && value["cancelled"] === false
    && typeof value["ticketId"] === "string" && EXTENSION_LIBRARY_SAVE_TICKET.test(value["ticketId"])) {
    return Object.freeze({ cancelled: false, ticketId: value["ticketId"] });
  }
  throw new TypeError("Extension Library save selection is invalid.");
}

function parseExtensionLibraryByteCount(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > 8 * 1024 * 1024 * 1024) {
    throw new TypeError("Extension Library native byte count is invalid.");
  }
  return value as number;
}

function isBoundedHostPath(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 32_768
    && value === value.trim() && !value.includes("\0");
}

function isPortableExtensionLibraryPath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 512 || value !== value.trim()
    || value.includes("\\") || value.includes(":") || value.startsWith("/")) return false;
  const segments = value.split("/");
  return segments.length <= 32 && segments.every((segment) => segment !== "" && segment !== "." && segment !== ".."
    && !segment.startsWith(".") && !segment.endsWith(".") && !segment.endsWith(" ")
    && EXTENSION_LIBRARY_PATH_SEGMENT.test(segment) && !EXTENSION_LIBRARY_WINDOWS_RESERVED.test(segment)
    && !EXTENSION_LIBRARY_SQLITE_SIDECAR.test(segment));
}

function validSetupShortcuts(value: unknown): boolean {
  if (!exactRecord(value, ["platform", "entries"]) || value.platform !== process.platform
    || !Array.isArray(value.entries) || !value.entries.length || value.entries.length > 1024) return false;
  const actions = new Set<string>();
  for (const entry of value.entries) {
    if (!exactRecord(entry, ["action", "combo"]) || typeof entry.action !== "string"
      || !/^[a-zA-Z][a-zA-Z0-9._:-]{0,159}$/u.test(entry.action) || Object.hasOwn(Object.prototype, entry.action) || actions.has(entry.action)) return false;
    actions.add(entry.action);
    const combo = entry.combo;
    if (combo === null) continue;
    const keys = ["code", "meta", "ctrl", "alt", "shift"];
    if (!exactRecord(combo, keys) && !exactRecord(combo, [...keys, "key"])) return false;
    if (typeof combo.code !== "string" || !/^[a-zA-Z][a-zA-Z0-9]{0,63}$/u.test(combo.code)
      || combo.key !== undefined && (typeof combo.key !== "string" || combo.key.length > 64 || /\p{Cc}/u.test(combo.key))
      || ["meta", "ctrl", "alt", "shift"].some(key => typeof combo[key] !== "boolean")) return false;
  }
  return true;
}

function exactRecord(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function parseDesktopNativeGamepadClientState(value: unknown): DesktopNativeGamepadClientState {
  const keys = ["version", "enabled", "preview"];
  if (value !== null && typeof value === "object" && Object.hasOwn(value, "switch2Usb")) keys.push("switch2Usb");
  if (!exactRecord(value, keys) || value["version"] !== 1 || typeof value["enabled"] !== "boolean" || typeof value["preview"] !== "boolean"
    || (keys.includes("switch2Usb") && typeof value["switch2Usb"] !== "boolean")) {
    throw new TypeError("Desktop native gamepad client state is invalid.");
  }
  return Object.freeze({ version: 1, enabled: value["enabled"], preview: value["preview"],
    ...(typeof value["switch2Usb"] === "boolean" ? { switch2Usb: value["switch2Usb"] } : {}) });
}

function parseDesktopNativeGamepadSnapshot(value: unknown): DesktopNativeGamepadSnapshot {
  if (!exactRecord(value, ["version", "revision", "status", "devices"]) || value["version"] !== 1 ||
    !Number.isSafeInteger(value["revision"]) || (value["revision"] as number) < 0 ||
    !isNativeGamepadStatus(value["status"]) || !Array.isArray(value["devices"]) || value["devices"].length > 4) {
    throw new TypeError("Desktop native gamepad snapshot is invalid.");
  }
  const devices = value["devices"].map(parseDesktopNativeGamepadDevice);
  if (new Set(devices.map((device) => device.family)).size !== devices.length) {
    throw new TypeError("Desktop native gamepad snapshot is invalid.");
  }
  return Object.freeze({
    version: 1,
    revision: value["revision"] as number,
    status: value["status"],
    devices: Object.freeze(devices)
  });
}

function parseDesktopNativeGamepadDevice(value: unknown): DesktopNativeGamepadDevice {
  if (!exactRecord(value, [
    "family", "name", "category", "transport", "batteryPercentage", "batteryState", "buttons", "axes"
  ]) || !isNativeGamepadFamily(value["family"]) || !nativeGamepadText(value["name"]) ||
    !nativeGamepadText(value["category"]) || !isNativeGamepadTransport(value["transport"]) ||
    (value["batteryPercentage"] !== null && (typeof value["batteryPercentage"] !== "number" ||
      !Number.isInteger(value["batteryPercentage"]) || value["batteryPercentage"] < 0 ||
      value["batteryPercentage"] > 100)) || !isNativeGamepadBatteryState(value["batteryState"])) {
    throw new TypeError("Desktop native gamepad device is invalid.");
  }
  return Object.freeze({
    family: value["family"],
    name: value["name"],
    category: value["category"],
    transport: value["transport"],
    batteryPercentage: value["batteryPercentage"],
    batteryState: value["batteryState"],
    buttons: parseNativeGamepadValues(value["buttons"], 17, 0, 1),
    axes: parseNativeGamepadValues(value["axes"], 4, -1, 1)
  });
}

function parseNativeGamepadValues(
  value: unknown,
  length: number,
  minimum: number,
  maximum: number
): readonly number[] {
  if (!Array.isArray(value) || value.length !== length || !value.every((entry) =>
    typeof entry === "number" && Number.isFinite(entry) && entry >= minimum && entry <= maximum)) {
    throw new TypeError("Desktop native gamepad input values are invalid.");
  }
  return Object.freeze([...value] as number[]);
}

function nativeGamepadText(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && value.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(value));
}

function isNativeGamepadFamily(value: unknown): value is DesktopNativeGamepadDevice["family"] {
  return value === "xbox" || value === "playstation" || value === "nintendo" || value === "generic";
}

function isNativeGamepadTransport(value: unknown): value is DesktopNativeGamepadDevice["transport"] {
  return value === "usb" || value === "bluetooth" || value === "unknown";
}

function isNativeGamepadBatteryState(value: unknown): value is DesktopNativeGamepadDevice["batteryState"] {
  return value === "unknown" || value === "discharging" || value === "charging" || value === "full";
}

function isNativeGamepadStatus(value: unknown): value is DesktopNativeGamepadSnapshot["status"] {
  return value === "idle" || value === "starting" || value === "waiting" || value === "connected" ||
    value === "unavailable" || value === "error";
}

function parseDesktopWindowInteractionSettings(value: unknown): DesktopWindowInteractionSettings {
  if (typeof value !== "object" || value === null || Array.isArray(value) ||
    Object.keys(value).join(",") !== "swallowActivationClick" ||
    typeof (value as Record<string, unknown>)["swallowActivationClick"] !== "boolean") {
    throw new TypeError("Desktop window-interaction settings are invalid.");
  }
  return Object.freeze({
    swallowActivationClick: (value as DesktopWindowInteractionSettings).swallowActivationClick
  });
}

function parseDesktopMicrophonePermissionSnapshot(value: unknown): DesktopMicrophonePermissionSnapshot {
  if (typeof value !== "object" || value === null || Array.isArray(value) || Object.keys(value).join(",") !== "status") {
    throw new TypeError("Desktop microphone permission snapshot is invalid.");
  }
  const status = (value as Record<string, unknown>)["status"];
  if (status !== "granted" && status !== "denied" && status !== "prompt" && status !== "unknown") {
    throw new TypeError("Desktop microphone permission status is invalid.");
  }
  return Object.freeze({ status });
}

function isDesktopSaveFileRequest(value: unknown): value is DesktopSaveFileRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return Object.keys(candidate).sort().join(",") === "bytes,mediaType,name"
    && typeof candidate["name"] === "string"
    && candidate["name"].length >= 1
    && candidate["name"].length <= 255
    && candidate["name"].trim() === candidate["name"]
    && !/[\u0000-\u001f\u007f<>:"\/\\|?*]/u.test(candidate["name"])
    && typeof candidate["mediaType"] === "string"
    && candidate["mediaType"].length >= 1
    && candidate["mediaType"].length <= 255
    && !/[\u0000-\u001f\u007f]/u.test(candidate["mediaType"])
    && candidate["bytes"] instanceof Uint8Array
    && candidate["bytes"].byteLength <= 256 * 1024 * 1024;
}

function parseDesktopBoolean(value: unknown): boolean {
  if (typeof value !== "boolean") throw new TypeError("Desktop boolean response is invalid.");
  return value;
}

function isNativeFileActionId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(value);
}

function isNativeFileActionRequestId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(value)
    && !value.startsWith("00000000-0000-");
}

function isDesktopListOpenWithAppsRequest(value: unknown): value is DesktopListOpenWithAppsRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const request = value as Record<string, unknown>;
  return Object.keys(request).sort().join(",") === "listOccurrence,name" &&
    isNativeFileActionId(request["listOccurrence"]) && isDesktopOpenWithName(request["name"]);
}

function isDesktopOpenFileWithAppRequest(value: unknown): value is DesktopOpenFileWithAppRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const request = value as Record<string, unknown>;
  return Object.keys(request).sort().join(",") === "appId,file,listOccurrence,requestId" &&
    isNativeFileActionRequestId(request["requestId"]) && isNativeFileActionId(request["listOccurrence"]) &&
    isNativeFileActionId(request["appId"]) && isDesktopSaveFileRequest(request["file"]);
}

function isDesktopOpenWithName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value &&
    new TextEncoder().encode(value).byteLength <= 240 && !/[\u0000-\u001f\u007f<>:"/\\|?*]/u.test(value) &&
    !/[. ]$/u.test(value) && value !== "." && value !== ".." &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(value);
}

function parseListOpenWithAppsResult(value: unknown): DesktopListOpenWithAppsResult {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Invalid open-with application list result.");
  }
  const result = value as Record<string, unknown>;
  const keys = Object.keys(result).sort().join(",");
  if (keys === "status" && (result["status"] === "cancelled" || result["status"] === "unavailable" ||
    result["status"] === "failed")) return Object.freeze({ status: result["status"] });
  if (keys !== "apps,listOccurrence,status" || result["status"] !== "listed" ||
    !isNativeFileActionId(result["listOccurrence"]) || !Array.isArray(result["apps"]) ||
    result["apps"].length > 12) {
    throw new TypeError("Invalid open-with application list result.");
  }
  const apps = result["apps"].map((value: unknown) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new TypeError("Invalid open-with application result.");
    }
    const app = value as Record<string, unknown>;
    const appKeys = Object.keys(app).sort().join(",");
    if ((appKeys !== "appId,label" && appKeys !== "appId,iconDataUrl,label") ||
      !isNativeFileActionId(app["appId"]) || typeof app["label"] !== "string" ||
      app["label"].length < 1 || app["label"].length > 256 || app["label"].trim() !== app["label"] ||
      /[\u0000-\u001f\u007f]/u.test(app["label"]) ||
      (appKeys.includes("iconDataUrl") && (typeof app["iconDataUrl"] !== "string" ||
        app["iconDataUrl"].length > 1024 * 1024 ||
        !/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/u.test(app["iconDataUrl"])))) {
      throw new TypeError("Invalid open-with application result.");
    }
    return Object.freeze({
      appId: app["appId"] as string,
      label: app["label"],
      ...(appKeys.includes("iconDataUrl") ? { iconDataUrl: app["iconDataUrl"] as string } : {})
    });
  });
  if (new Set(apps.map((app) => app.appId)).size !== apps.length) {
    throw new TypeError("Invalid duplicate open-with application result.");
  }
  return Object.freeze({
    status: "listed",
    listOccurrence: result["listOccurrence"],
    apps: Object.freeze(apps)
  });
}

function parseFileCopyResult(value: unknown): DesktopCopyFileResult {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError("Invalid file copy result.");
  const result = value as Record<string, unknown>;
  if (result["status"] === "copied" || result["status"] === "cancelled" || result["status"] === "unknown" || result["status"] === "unavailable" || result["status"] === "blocked") return { status: result["status"] };
  if (result["status"] === "failed" && (result["reason"] === "capacity" || result["reason"] === "storage" || result["reason"] === "helper")) return { status: "failed", reason: result["reason"] };
  throw new TypeError("Invalid file copy result.");
}

function parseFileOpenResult(value: unknown): DesktopOpenFileResult {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError("Invalid file open result.");
  const result = value as Record<string, unknown>;
  const keys = Object.keys(result).sort().join(",");
  if (keys === "status" && (result["status"] === "opened" || result["status"] === "cancelled" || result["status"] === "unknown" || result["status"] === "unavailable")) return { status: result["status"] };
  if (keys === "reason,status" && result["status"] === "failed" && (result["reason"] === "capacity" || result["reason"] === "storage" || result["reason"] === "open")) return { status: "failed", reason: result["reason"] };
  throw new TypeError("Invalid file open result.");
}

function isDesktopRevealArtifactSourceRequest(value: unknown): value is DesktopRevealArtifactSourceRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const request = value as Record<string, unknown>;
  return Object.keys(request).sort().join(",") === "artifactId,profileId,requestId,serverId,sessionId" &&
    isNativeFileActionRequestId(request["requestId"]) &&
    isOpaqueFileActionIdentity(request["profileId"]) &&
    isOpaqueFileActionIdentity(request["serverId"]) &&
    isOpaqueFileActionIdentity(request["sessionId"]) &&
    isOpaqueFileActionIdentity(request["artifactId"]);
}

function isOpaqueFileActionIdentity(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,191}$/u.test(value);
}

function parseWorkspaceFileSourceResult(value: unknown): DesktopWorkspaceFileSourceResult {
  if (typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).join() === "status") {
    const { status } = value as Record<string, unknown>;
    if (status === "opened" || status === "revealed" || status === "previewed" || status === "cancelled" || status === "unavailable" || status === "failed") {
      return { status };
    }
  }
  throw new TypeError("Invalid Workspace file action result.");
}

function parseArtifactSourceRevealResult(value: unknown): DesktopRevealArtifactSourceResult {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Invalid Artifact source reveal result.");
  }
  const result = value as Record<string, unknown>;
  const keys = Object.keys(result).sort().join(",");
  if (keys === "status" && (result["status"] === "revealed" || result["status"] === "cancelled" ||
    result["status"] === "unknown" || result["status"] === "unavailable")) {
    return { status: result["status"] };
  }
  if (keys === "reason,status" && result["status"] === "failed" &&
    (result["reason"] === "capacity" || result["reason"] === "reveal")) {
    return { status: "failed", reason: result["reason"] };
  }
  throw new TypeError("Invalid Artifact source reveal result.");
}

function isDesktopUpdateStatus(value: unknown): value is DesktopUpdateStatus {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (candidate["status"] === "checking") {
    return hasExactDesktopUpdateStatusKeys(candidate, ["status"]);
  }
  if (candidate["status"] === "idle") {
    if (candidate["availability"] === "available") {
      return hasExactDesktopUpdateStatusKeys(candidate, ["status", "availability"]);
    }
    return candidate["availability"] === "unavailable"
      && isDesktopUpdateUnavailableReason(candidate["reason"])
      && hasExactDesktopUpdateStatusKeys(candidate, ["status", "availability", "reason"]);
  }
  if (candidate["status"] === "downloading") {
    return isDesktopUpdateVersion(candidate["version"])
      && isDesktopUpdateProgress(candidate)
      && hasExactDesktopUpdateStatusKeys(candidate, [
        "status", "version", "progress", "transferred", "total", "bytesPerSecond"
      ]);
  }
  if (candidate["status"] === "superseding") {
    return isDesktopUpdateVersion(candidate["version"])
      && isDesktopUpdateVersion(candidate["nextVersion"])
      && isDesktopUpdateProgress(candidate)
      && hasExactDesktopUpdateStatusKeys(candidate, [
        "status", "version", "nextVersion", "progress", "transferred", "total", "bytesPerSecond"
      ]);
  }
  if (candidate["status"] === "ready") {
    return isDesktopUpdateVersion(candidate["version"])
      && hasExactDesktopUpdateStatusKeys(candidate, ["status", "version"]);
  }
  if (candidate["status"] === "manual-download") {
    return (candidate["reason"] === "linux-manual-only" || candidate["reason"] === "unsupported-platform")
      && hasExactDesktopUpdateStatusKeys(candidate, ["status", "reason"]);
  }
  if (candidate["status"] === "error") {
    return isDesktopUpdateErrorKind(candidate["errorKind"])
      && (candidate["version"] === undefined || isDesktopUpdateVersion(candidate["version"]))
      && hasExactDesktopUpdateStatusKeys(candidate, [
        "status", "errorKind", ...(candidate["version"] === undefined ? [] : ["version"])
      ]);
  }
  return false;
}

function isDesktopUpdateProgress(candidate: Record<string, unknown>): boolean {
  return typeof candidate["progress"] === "number"
    && Number.isFinite(candidate["progress"])
    && candidate["progress"] >= 0
    && candidate["progress"] <= 100
    && isDesktopUpdateCounter(candidate["transferred"])
    && isDesktopUpdateCounter(candidate["total"])
    && isDesktopUpdateCounter(candidate["bytesPerSecond"])
    && candidate["transferred"] <= candidate["total"]
    && (candidate["progress"] !== 100 || candidate["total"] === 0 || candidate["transferred"] === candidate["total"]);
}

function isDesktopUpdateCounter(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function hasExactDesktopUpdateStatusKeys(
  candidate: Record<string, unknown>,
  requiredKeys: readonly string[]
): boolean {
  if (candidate["startup"] !== undefined && candidate["startup"] !== true) return false;
  const expectedKeys = candidate["startup"] === true ? [...requiredKeys, "startup"] : requiredKeys;
  const actualKeys = Object.keys(candidate);
  return actualKeys.length === expectedKeys.length
    && expectedKeys.every((key) => Object.prototype.hasOwnProperty.call(candidate, key));
}

function isDesktopUpdateVersion(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128;
}

function isDesktopUpdateUnavailableReason(value: unknown): boolean {
  return value === "development" || value === "feed-unconfigured" || value === "versionless-build" ||
    value === "updater-disabled";
}

function isDesktopUpdateErrorKind(value: unknown): boolean {
  return value === "configuration"
    || value === "check"
    || value === "download"
    || value === "orchestrator-shutdown"
    || value === "apply";
}

function parseDesktopUpdateAutoRelaunchSettings(value: unknown): DesktopUpdateAutoRelaunchSettings {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Desktop auto relaunch settings are invalid.");
  }
  const candidate = value as Record<string, unknown>;
  if (Object.keys(candidate).sort().join(",") !== "autoRelaunchOnIdle,defaultAutoRelaunchOnIdle,isCustomized" ||
    typeof candidate["autoRelaunchOnIdle"] !== "boolean" ||
    typeof candidate["isCustomized"] !== "boolean" ||
    typeof candidate["defaultAutoRelaunchOnIdle"] !== "boolean") {
    throw new TypeError("Desktop auto relaunch settings are invalid.");
  }
  return Object.freeze({
    autoRelaunchOnIdle: candidate["autoRelaunchOnIdle"],
    isCustomized: candidate["isCustomized"],
    defaultAutoRelaunchOnIdle: candidate["defaultAutoRelaunchOnIdle"]
  });
}

function parseDesktopUpdateChannelSettings(value: unknown): DesktopUpdateChannelSettings {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Desktop update channel settings are invalid.");
  }
  const candidate = value as Record<string, unknown>;
  const keys = Object.keys(candidate).sort().join(",");
  if (keys !== "defaultEnableBeta,enableBeta,isCustomized" ||
    typeof candidate["enableBeta"] !== "boolean" ||
    typeof candidate["isCustomized"] !== "boolean" ||
    typeof candidate["defaultEnableBeta"] !== "boolean") {
    throw new TypeError("Desktop update channel settings are invalid.");
  }
  return Object.freeze({
    enableBeta: candidate["enableBeta"],
    isCustomized: candidate["isCustomized"],
    defaultEnableBeta: candidate["defaultEnableBeta"]
  });
}

function parseDesktopUpdateChannelProbeResult(value: unknown): DesktopUpdateChannelProbeResult {
  if (typeof value !== "object" || value === null || Array.isArray(value) ||
    Object.keys(value).join(",") !== "available" ||
    typeof (value as Record<string, unknown>)["available"] !== "boolean") {
    throw new TypeError("Desktop beta-channel probe result is invalid.");
  }
  return Object.freeze({ available: (value as { readonly available: boolean }).available });
}

function parseDesktopUpdateRelaunchResult(value: unknown): DesktopUpdateRelaunchResult {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Desktop update relaunch result is invalid.");
  }
  const candidate = value as Record<string, unknown>;
  if (candidate["accepted"] === true && Object.keys(candidate).join(",") === "accepted") {
    return Object.freeze({ accepted: true });
  }
  const reason = candidate["reason"];
  if (candidate["accepted"] !== false || Object.keys(candidate).sort().join(",") !== "accepted,reason" ||
    (reason !== "not-ready" && reason !== "busy" && reason !== "orchestrator-shutdown-failed" && reason !== "apply-failed")) {
    throw new TypeError("Desktop update relaunch result is invalid.");
  }
  return Object.freeze({ accepted: false, reason });
}

function parseDesktopGlobalVoiceShortcutPreference(value: unknown): DesktopGlobalVoiceShortcutPreference {
  if (value === "disabled") return value;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Global voice shortcut is invalid.");
  }
  const candidate = value as Record<string, unknown>;
  if (Object.keys(candidate).sort().join(",") !== "alt,code,ctrl,fn,meta,shift"
    || typeof candidate["code"] !== "string"
    || candidate["code"].length === 0
    || candidate["code"].length > 32
    || typeof candidate["meta"] !== "boolean"
    || typeof candidate["ctrl"] !== "boolean"
    || typeof candidate["alt"] !== "boolean"
    || typeof candidate["shift"] !== "boolean"
    || typeof candidate["fn"] !== "boolean") {
    throw new TypeError("Global voice shortcut is invalid.");
  }
  return Object.freeze({
    code: candidate["code"],
    meta: candidate["meta"],
    ctrl: candidate["ctrl"],
    alt: candidate["alt"],
    shift: candidate["shift"],
    fn: candidate["fn"]
  });
}

function parseWaylandVoiceStatus(value: unknown): WaylandVoiceStatus | undefined {
  if (!nativeRecord(value) || typeof value.hyprland !== "boolean") return;
  const { state, trigger, hyprland } = value;
  if (state !== "disabled" && state !== "connecting" && state !== "available" && state !== "bound"
    && state !== "unavailable" && state !== "identity" && state !== "dependency") return;
  if (trigger !== undefined && (state !== "bound" || typeof trigger !== "string" || trigger.length > 512)) return;
  return Object.freeze({ state, hyprland, ...(trigger ? { trigger } : {}) });
}

function parseDesktopGlobalVoiceShortcutResult(value: unknown): DesktopGlobalVoiceShortcutResult {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Global voice shortcut result is invalid.");
  }
  const candidate = value as Record<string, unknown>;
  if (candidate["accepted"] === true
    && (candidate["activation"] === "toggle" || candidate["activation"] === "hold")
    && Object.keys(candidate).sort().join(",") === "accepted,activation") {
    return Object.freeze({ accepted: true, activation: candidate["activation"] });
  }
  const reason = candidate["reason"];
  if (candidate["accepted"] === false
    && (reason === "unsupported" || reason === "in-use" || reason === "permission")
    && Object.keys(candidate).sort().join(",") === "accepted,reason") {
    return Object.freeze({ accepted: false, reason });
  }
  throw new TypeError("Global voice shortcut result is invalid.");
}

function parseDesktopGlobalVoiceCommand(value: unknown): DesktopGlobalVoiceCommand | undefined {
  if (isExactGlobalVoiceRecord(value, ["type", "generation", "original"])) {
    const { type, generation, original } = value;
    return type === "replay" && isDesktopGlobalVoiceGeneration(generation) && isDesktopGlobalVoiceGeneration(original)
      && BigInt(original) < BigInt(generation) ? Object.freeze({ type, generation, original }) : undefined;
  }
  if (isExactGlobalVoiceRecord(value, ["type", "generation", "targetCategory"])) {
    const { type, generation, targetCategory } = value;
    if ((type !== "start" && type !== "retry") || !isDesktopGlobalVoiceGeneration(generation)) return undefined;
    switch (targetCategory) {
      case "code_editor": case "terminal": case "chat": case "email": case "document": case "browser":
        return Object.freeze({ type, generation, targetCategory });
      default: return undefined;
    }
  }
  if (!isExactGlobalVoiceRecord(value, ["type", "generation"])) return undefined;
  const type = value["type"];
  const generation = value["generation"];
  return type === "start" || type === "submit" || type === "cancel" || type === "retry"
    ? (isDesktopGlobalVoiceGeneration(generation)
      ? Object.freeze({ type, generation })
      : undefined)
    : undefined;
}

function parseDesktopGlobalVoiceStatus(value: unknown): DesktopGlobalVoiceStatus {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Global voice status is invalid.");
  }
  const candidate = value as Record<string, unknown>;
  const state = candidate["state"];
  const generation = candidate["generation"];
  if (!isDesktopGlobalVoiceGeneration(generation, true) || (generation === "0" && state !== "idle")) {
    throw new TypeError("Global voice status is invalid.");
  }
  if ((state === "idle" || state === "starting")
    && hasExactGlobalVoiceKeys(candidate, ["state", "generation"])) {
    return Object.freeze({ state, generation });
  }
  if (state === "listening" || state === "submitting") {
    if (!hasExactGlobalVoiceKeys(candidate, ["state", "generation", "transcript"])
      || typeof candidate["transcript"] !== "string"
      || candidate["transcript"].length > 4_096
      || /\u0000/u.test(candidate["transcript"])) {
      throw new TypeError("Global voice status is invalid.");
    }
    return Object.freeze({ state, generation, transcript: candidate["transcript"] });
  }
  const errorKind = candidate["errorKind"];
  if (state === "error"
    && hasExactGlobalVoiceKeys(candidate, ["state", "generation", "errorKind"])
    && (errorKind === "unsupported" || errorKind === "permission" || errorKind === "microphone"
      || errorKind === "service" || errorKind === "empty" || errorKind === "insertion" || errorKind === "retryAudio")) {
    return Object.freeze({ state, generation, errorKind });
  }
  throw new TypeError("Global voice status is invalid.");
}

function parseDesktopGlobalVoiceCommitRequest(value: unknown): DesktopGlobalVoiceCommitRequest {
  if (!isExactGlobalVoiceRecord(value, ["generation", "text"])) {
    throw new TypeError("Global voice result is invalid.");
  }
  const generation = value["generation"];
  const text = value["text"];
  if (!isDesktopGlobalVoiceGeneration(generation)
    || typeof text !== "string" || text.length === 0 || text.length > 64 * 1024 || /\u0000/u.test(text)) {
    throw new TypeError("Global voice result is invalid.");
  }
  return Object.freeze({ generation, text });
}

function isDesktopGlobalVoiceGeneration(value: unknown, allowIdle = false): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 16
    || !/^(?:0|[1-9][0-9]*)$/u.test(value)) return false;
  if (!allowIdle && value === "0") return false;
  return BigInt(value) <= BigInt(Number.MAX_SAFE_INTEGER);
}

function hasExactGlobalVoiceKeys(
  value: Record<string, unknown>,
  keys: readonly string[]
): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length
    && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function isExactGlobalVoiceRecord(
  value: unknown,
  keys: readonly string[]
): value is Record<string, unknown> {
  return typeof value === "object"
    && value !== null
    && !Array.isArray(value)
    && hasExactGlobalVoiceKeys(value as Record<string, unknown>, keys);
}

function parseDesktopGlobalVoiceAccessibilitySnapshot(value: unknown): DesktopGlobalVoiceAccessibilitySnapshot {
  if (typeof value !== "object" || value === null || Array.isArray(value)
    || Object.keys(value).join(",") !== "status") {
    throw new TypeError("Global voice accessibility status is invalid.");
  }
  const status = (value as Record<string, unknown>)["status"];
  if (status !== "granted" && status !== "denied" && status !== "not-required" && status !== "unknown") {
    throw new TypeError("Global voice accessibility status is invalid.");
  }
  return Object.freeze({ status });
}

function parseDesktopGlobalVoiceInputMonitoringSnapshot(value: unknown): DesktopGlobalVoiceInputMonitoringSnapshot {
  if (typeof value !== "object" || value === null || Array.isArray(value)
    || Object.keys(value).join(",") !== "status") {
    throw new TypeError("Global voice input monitoring status is invalid.");
  }
  const status = (value as Record<string, unknown>)["status"];
  if (status !== "granted" && status !== "denied" && status !== "not-required" && status !== "unknown") {
    throw new TypeError("Global voice input monitoring status is invalid.");
  }
  return Object.freeze({ status });
}

function parseDesktopGlobalVoiceShortcutRecoverySnapshot(value: unknown): DesktopGlobalVoiceShortcutRecoverySnapshot {
  if (typeof value !== "object" || value === null || Array.isArray(value)
    || Object.keys(value).join(",") !== "failed"
    || typeof (value as Record<string, unknown>)["failed"] !== "boolean") {
    throw new TypeError("Global voice shortcut recovery status is invalid.");
  }
  return Object.freeze({ failed: (value as Record<string, boolean>)["failed"] as boolean });
}

function parseDesktopGlobalVoiceShortcutCaptureKeys(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value) || value.length > 16) return undefined;
  const keys = value.filter((entry): entry is string => typeof entry === "string" && entry.length <= 32);
  return keys.length === value.length ? Object.freeze([...keys]) : undefined;
}
