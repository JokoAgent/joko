import {
  app,
  autoUpdater as nativeAutoUpdater,
  BrowserWindow,
  clipboard,
  contentTracing,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  net,
  nativeTheme,
  nativeImage,
  Notification,
  powerMonitor,
  powerSaveBlocker,
  safeStorage,
  screen,
  session,
  shell,
  systemPreferences,
  Tray,
  protocol,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type NativeImage,
  type MessageBoxOptions,
  type OpenDialogOptions,
  type WebContents
} from "electron";
import windowStateKeeper from "electron-window-state";
import { MainInspectorGeometry } from "./main-inspector-geometry.js";
import { CredentialDecryptCache } from "./credential-decrypt-cache.js";
import { toggleApplicationWindowFullscreen } from "./window-fullscreen.js";
import { broadcastDesktopUpdateSettings } from "./update-settings-broadcast.js";
import { promoteExternalWindowActivation } from "./external-window-activation.js";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { execFile, spawn } from "node:child_process";
import { hostname, release as operatingSystemRelease } from "node:os";
import { appendFileSync, writeFileSync } from "node:fs";
import { lstat, readFile, readdir, realpath, stat, unlink } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  DESKTOP_CHANNELS,
  type DesktopApplicationMenuCommand,
  type DesktopDeepLinkDelivery,
  type DesktopDeepLinkNavigation,
  type DesktopDiscoveredNode,
  type DesktopFile,
  type DesktopGlobalVoiceCommand,
  type DesktopGlobalVoiceErrorKind,
  type DesktopGlobalVoiceShortcut,
  type DesktopGlobalVoiceShortcutResult,
  type DesktopGlobalVoiceStatus,
  type DesktopManagedOrchestratorConnection,
  type DesktopManagedOrchestratorRecoveryReason,
  type DesktopManagedOrchestratorStatus,
  type DesktopRemoteDesktopPermissions,
  type DesktopRemoteDesktopSnapshot,
  type DesktopMainWindowCloseSettings,
  type DesktopWallpaperSettings,
  type DesktopLocale,
  type DesktopSystemLocale,
  type DesktopNativeTaskStatusAction,
  type DesktopNativeTaskStatusDisplay,
  type DesktopNativeTaskStatusSoundChoice,
  type DesktopNativeTaskStatusSettings,
  type DesktopNativeGamepadSnapshot,
  type DesktopPageSearchResult,
  type DesktopRuntimeProcessMonitorOwner,
  type DesktopSaveFileRequest,
  type DesktopSessionDragPreviewRequest,
  type DesktopSessionWindowOpenRequest,
  type DesktopSessionWindowOwner,
  type DesktopConversationDragTarget,
  type DesktopPartnerWindowOwner,
  type DesktopUpdateChannelRelaunchRequest,
  type DesktopUpdateRelaunchRequest,
  type DesktopUpdateRelaunchResult,
  type DesktopUpdateChannelSettings,
  type DesktopUpdateStatus,
  INSPECTOR_WINDOW_FEATURES,
  INSPECTOR_WINDOW_FRAME_NAME,
  INSPECTOR_WINDOW_URL,
  isDesktopExtensionWindowOwner,
  desktopExtensionWindowKey,
  type DesktopExtensionWindowOwner,
  isDesktopProjectDirectoryRequest,
  isDesktopSessionDragGestureId,
  isDesktopSessionDragPreviewRequest,
  isDesktopSessionWindowOpenRequest,
  isDesktopPartnerWindowOwner,
  isInspectorWindowOpenRequest,
  isDesktopLocale,
  requireCurrentDesktopMainDocumentOccurrence,
  parseDesktopGlobalVoiceCommitRequest,
  parseDesktopGlobalVoiceStatus,
  parseDesktopNativeGamepadClientState,
  parseDesktopPageSearchRequest,
  parseDesktopPageSearchStopAction
} from "./channels.js";
import { readDesktopPreferredSystemLocale } from "./system-locale.js";
import {
  parseDesktopRuntimeProcessSample,
  parseDesktopRuntimeProcessMonitorOpenResult,
  parseDesktopRuntimeProcessMonitorOwner,
  parseDesktopRuntimeProcessMonitorRequest,
  parseDesktopRuntimeProcessMonitorResponse,
  parseDesktopRuntimeProcessMonitorRetirement,
  retireRuntimeProcessMonitorForReplacement,
  RuntimeProcessMonitorBroker,
  RuntimeProcessMonitorRetirementAcknowledgements,
  sameDesktopRuntimeProcessMonitorOwner,
  shouldRecoverRuntimeProcessMonitorRenderer
} from "./runtime-process-monitor.js";
import { InspectorWindowLifecycle } from "./inspector-window-lifecycle.js";
import { observePackagedSmokeWindowRetirement } from "./packaged-smoke-window-retirement.js";
import { verifyPackagedSmokeTimeline, type TimelineCopyAction } from "./packaged-smoke-timeline-copy.js";
import { DesktopRuntimeProcessSampler } from "./desktop-runtime-processes.js";
import { projectDirectoryAuthorityMatches } from "./project-directory-authority.js";
import { DesktopRemoteDesktopViewerWindows } from "./remote-desktop-viewer-windows.js";
import { DesktopRemoteDesktopViewerPrewarmScheduler } from "./remote-desktop-viewer-prewarm.js";
import { DesktopRemoteCredentialsNative } from "./remote-desktop-credentials-native.js";
import { createDesktopRemoteDesktopViewerPreferencesStore } from "./remote-desktop-viewer-preferences.js";
import {
  DESKTOP_DEEP_LINK_SCHEME,
  DesktopDeepLinkDeliveryBuffer,
  DesktopInboundOpenIntentFence,
  buildDesktopSessionDeepLink,
  desktopDeepLinkDeliveryMatchesAcknowledgement,
  isDesktopMainDocumentReplacementNavigation,
  parseDesktopDeepLinkAcknowledgement,
  parseDesktopDeepLink,
  type DesktopDeepLinkOffer,
  type DesktopInboundOpenIntent
} from "./deep-link.js";
import {
  bindDesktopOpenIntentIngress,
  type DesktopOpenIntentIngressSource
} from "./desktop-open-intents.js";
import {
  clampWindowBoundsToWorkArea,
  pointIsInsideRectangle,
  sessionWindowDropBounds,
  SESSION_DRAG_PREVIEW_SIZE,
  type DesktopPoint,
  type DesktopRectangle
} from "./session-window-drop.js";
import {
  SessionWindowRegistry,
  groupAlertWindow,
  taskAlertAddress,
  taskAlertWindow,
  partnerWindowOwnerMayRequest,
  sessionWindowOwnerMayRequest
} from "./session-window-owner.js";
import { conversationWindowInitialBounds } from "./session-window-geometry.js";
import {
  sessionDragPreviewDataUrl,
  SessionDragPreviewCoordinator,
  SessionDragNativeResultFence,
  type NativeSessionDragPreviewWindow
} from "./session-drag-preview.js";
import {
  DesktopAttentionBadgeController,
  parseDesktopAttentionKey,
  type DesktopAttentionPresentation
} from "./attention-badge.js";
import {
  DesktopNotificationCoordinator,
  parseDesktopNotification
} from "./desktop-notification.js";
import {
  DesktopMainDocumentOccurrenceAuthority,
  isDesktopMainDocumentClaim
} from "./main-document-occurrence.js";
import {
  installWindowsApplicationIdentity
} from "./desktop-identity.js";
import {
  prepareDesktopManagedWorkspaceDirectory,
  prepareDesktopUserDataDirectory,
  resolveDesktopUserDataDirectory
} from "./desktop-user-data.js";
import { verifyPackagedWebBundle } from "./bundle.js";
import {
  ApplicationMenuShortcutRecordingLeases,
  createMacApplicationMenuConfigurationState,
  installMacApplicationMenu,
  parseMacApplicationMenuConfigurationPatch
} from "./application-menu.js";
import { scanLanOrchestratorNodes } from "./lan-discovery.js";
import {
  createDesktopKeepAwakeController,
  type DesktopKeepAwakeController
} from "./keep-awake-controller.js";
import {
  SourceAwareVoiceLease,
  type VoicePressLease,
  type VoiceLeaseStopReason
} from "./dedicated-hardware-action/voice-lease.js";
import {
  settleCompleteExitOperations,
  settleGlobalVoiceForExit
} from "./complete-exit-coordination.js";
import { DedicatedHardwareActionRouter } from "./dedicated-hardware-action/router.js";
import {
  DedicatedHardwareTaskFocusFence,
  parseDedicatedHardwareTaskFocusAcknowledgement,
  sendDedicatedHardwareActionDelivery
} from "./dedicated-hardware-action/task-focus-fence.js";
import {
  SystemFrontmostInputController,
  createPlatformSystemFrontmostInput
} from "./dedicated-hardware-action/system-frontmost-input.js";
import { SystemFrontmostVoiceController } from "./dedicated-hardware-action/system-frontmost-voice.js";
import { loadNativeSystemFrontmostInput } from "./native-system-frontmost-input.js";
import { configureNativeTrackpadInput, installNativeTrackpad } from "./native-trackpad.js";
import {
  createNativeGamepadRuntime,
  resolveNativeGamepadDirectory,
  type NativeGamepadRuntime
} from "./native-gamepad.js";
import {
  DesktopNativeGamepadDocumentAuthority,
  type DesktopNativeGamepadDocumentOwner
} from "./native-gamepad-document.js";
import {
  createDedicatedHardwareMainActionRuntime,
  type DedicatedHardwareMainActionRuntime
} from "./dedicated-hardware-main-actions.js";
import {
  createDedicatedHardwareMainController,
  type DedicatedHardwareMainController,
  type DedicatedHardwareProjectedState
} from "./dedicated-hardware-main-controller.js";
import { dedicatedHardwareSdkStagingDirectory } from "./dedicated-hardware-sdk.js";
import { resolveDedicatedHardwareRuntime } from "./dedicated-hardware-runtime.js";
import { createDedicatedHardwarePermissionRecovery } from "./dedicated-hardware/permission-recovery.js";
import {
  DEDICATED_HARDWARE_MODEL_IDS,
  createDedicatedHardwareHostClient,
  createDedicatedHardwareInputController,
  createDedicatedHardwareSettingsStore,
  createDefaultDedicatedHardwareSettings,
  createElectronDedicatedHardwareUtilityFactory,
  isDedicatedHardwareModelId,
  parseDedicatedHardwareSettings,
  parseDedicatedHardwareUtilityMessage,
  type DedicatedHardwareModelId,
  type DedicatedHardwareSettings
} from "./dedicated-hardware/index.js";
import {
  createDesktopKeepAwakeSettingsStore,
  type PortableKeepAwakeSettingsStore
} from "./keep-awake-settings.js";
import {
  broadcastDesktopKeepAwakeSettings,
  createDesktopKeepAwakeSettingsCoordinator,
  type DesktopKeepAwakeSettingsCoordinator
} from "./keep-awake-settings-coordinator.js";
import {
  broadcastDesktopWindowInteractionSettings,
  createDesktopWindowInteractionSettingsStore,
  type DesktopWindowInteractionSettingsStore
} from "./window-interaction-settings.js";
import { desktopWindowBackground, isDesktopWindowTheme, openDesktopWindowAppearance } from "./window-appearance.js";
import {
  createDesktopMainWindowCloseSettingsStore,
  parseMainWindowCloseSettingsChange,
  type DesktopMainWindowCloseSettingsStore
} from "./window-close-settings.js";
import { startWallpaperPlayback } from "./wallpaper-playlist.js";
import { DesktopWallpaperStore } from "./wallpaper-store.js";
import { DesktopDockIcon } from "./dock-icon.js";
import { DesktopAppPresence } from "./app-presence.js";
import { registerDesktopLoginItemIpc } from "./login-item.js";
import { ScreenshotTranslationStore } from "./screenshot-translation-store.js";
import { DesktopRegionCapture, supportsRegionCapture, type RegionCaptureNode } from "./region-capture.js";
import { DesktopMenuBar, createMenuBarSettingsStore, registerMenuBarIpc } from "./menu-bar.js";
import { QuotaTrayHost } from "./quota-tray-host.js";
import { DesktopSetupAppearanceHost, registerDesktopSetupAppearanceIpc } from "./setup-appearance-host.js";
import { verifyMenuBarHelper } from "./menu-bar-native-host.js";
import { PrepareDeviceSshIdentityRequestSchema, PrepareDeviceSshIdentityResponseSchema, ChangeDeviceSshAccessRequestSchema, ReadDeviceSshAccessResponseSchema, ChangeDeviceSshAccessResponseSchema, DeviceSshService } from "@joko/contracts";
import { DesktopLocalAgentService, DevicePeerService, DeviceTerminalService, DeviceTerminalSettingsSchema, HelpService,
  ManageReceivedProviderShareNotesRequestSchema, ManageReceivedProviderShareNotesResponseSchema, ProviderSharingService,
  ManageProductFeedbackRequestSchema, ManageProductFeedbackResponseSchema, ProductFeedbackAction, SetDeviceTerminalSettingsRequestSchema,
  isMenubarSupportedPlatform } from "@joko/contracts";
import { createClient, type Client, type Transport } from "@connectrpc/connect";
import { fromBinary, toBinary } from "@bufbuild/protobuf";
import { timestampMs } from "@bufbuild/protobuf/wkt";
import { withManagedDesktopHostAuthority } from "./managed-desktop-host-authority.js";
import { browserHostReviewDialog, reviewBrowserHost } from "./browser-host-review.js";
import { watchBrowserTaskFocus } from "./browser-task-focus.js";
import { DesktopSetupCredentialNotices, watchDesktopSetupCredentialNotices } from "./setup-credential-notices.js";
import { registerDesktopExtensionForms } from "./extension-form-host.js";
import { DESKTOP_WALLPAPER_SCHEME, createDesktopWallpaperProtocolHandler } from "./wallpaper-protocol.js";
import { DesktopMcpAppHost, MCP_APP_CAPTURE, MCP_APP_SCHEME } from "./mcp-app-host.js";
import { DesktopExtensionOAuthHost } from "./extension-oauth-host.js";
import { registerDesktopWallpaperIpc } from "./wallpaper-ipc.js";
import {
  createDesktopNativeTaskStatusSettingsStore,
  type DesktopNativeTaskStatusSettingsStore
} from "./native-task-status-settings.js";
import {
  createDesktopNativeTaskStatusLayoutSettingsStore,
  type DesktopNativeTaskStatusLayoutSettingsStore
} from "./native-task-status-layout-settings.js";
import {
  deliverDesktopNativeTaskStatusAction,
  isNativeTaskStatusAvailable,
  isSilentDesktopNativeTaskStatusSound,
  parseDesktopNativeTaskStatusSettings,
  parseDesktopNativeTaskStatusSoundChoice,
  parseDesktopNativeTaskStatusSnapshot,
  parseDesktopNativeTaskStatusVisibleSessionIds
} from "./native-task-status.js";
import { parseGroups as parseNativeTaskStatusGroups } from "./native-task-status-contract.js";
import {
  createMacNativeTaskStatusHost,
  NATIVE_TASK_STATUS_WINDOW_INTERACTION,
  type MacNativeTaskStatusHost,
  type NativeTaskStatusWindow,
  type NativeTaskStatusWindowBounds,
  type NativeTaskStatusWindowRetirementReason
} from "./mac-native-task-status-host.js";
import {
  isAllowedDesktopClipboardWriteRequest,
  isAllowedDesktopMicrophoneRequest,
  mapDesktopMicrophonePermissionStatus,
  microphoneMainFrameFromPermissionDetails,
  microphoneMediaTypesFromPermissionDetails
} from "./microphone-permission.js";
import { registerDesktopSpeakerIpc } from "./voice-speaker.js";
import { registerLocalAsr } from "./local-asr.js";
import { DesktopPerformanceRecording } from "./performance-recording.js";
import { planProjectConfigurationConversion } from "./project-configuration-conversion.js";
import { createProviderModelRefreshHostLifecycle } from "./provider-model-refresh-lifecycle.js";
import {
  DesktopGlobalShortcutRegistration,
  desktopGlobalVoiceAccelerator,
  parseDesktopGlobalVoiceShortcut
} from "./global-voice-shortcut.js";
import { DesktopGlobalVoiceShortcutBinding } from "./global-voice-shortcut-binding.js";
import { openVoicePortal, waylandSession, WaylandVoiceShortcut } from "./wayland-voice-shortcut.js";
import {
  GlobalVoiceShortcutRecovery,
  type GlobalVoiceShortcutRecoveryTarget
} from "./global-voice-shortcut-recovery.js";
import {
  NativeVoiceShortcutListener,
  NativeVoiceShortcutCaptureSubscriptions,
  NativeVoiceShortcutRegistration,
  nativeVoiceShortcutReservationAccelerator,
  nativeVoiceShortcutTarget,
  resolveNativeVoiceShortcutBinaryPath,
  type NativeVoiceInputMonitoringStatus
} from "./native-voice-shortcut.js";
import {
  ExternalTextInsertionCoordinator
} from "./external-text-insertion.js";
import {
  MacShortcutVoicePasteTarget,
  captureShortcutVoiceDocumentTarget,
  type ShortcutVoiceDocumentTarget
} from "./global-voice-paste-target.js";
import {
  createSystemAudioMuteBackend,
  SystemAudioMuteGuard
} from "./system-audio-mute.js";
import { createManagedExitFence } from "./managed-exit-fence.js";
import { probeManagedRuntimeActivity } from "./managed-runtime-activity.js";
import {
  createPackagedSmokeTaskInvitation,
  createPackagedSmokeTask,
  findPackagedSmokeTaskVisibilityKey,
  runPackagedSmokeTimelineTurn,
  verifyPackagedSmokeTask,
  type PackagedSmokeTask,
  type PackagedSmokeTaskOptions
} from "./packaged-smoke-task.js";
import {
  cleanupPackagedSmokeClipboard,
  hasOnlyEmptyPackagedSmokeClipboardFormats,
  isPackagedSmokeRestorableClipboardFormat,
  isPackagedSmokeClipboardObservationOwned,
  packagedSmokeClipboardHtmlForWrite,
  packagedSmokeSystemClipboardText,
  type PackagedSmokeClipboardObservation
} from "./packaged-smoke-clipboard-cleanup.js";
import {
  canRespawnManagedOrchestratorAfterProbe,
  commitVerifiedManagedOrchestratorAdoption,
  completeVerifiedManagedOrchestratorLogout,
  isManagedOrchestratorDatabaseQuarantined,
  loadOrCreateManagedOrchestratorDeviceId,
  managedOrchestratorOutboundProxySnapshotEnvironment,
  ManagedOrchestratorAuthorizationUnavailableError,
  ManagedOrchestratorDatabaseCorruptionError,
  persistManagedOrchestratorDeviceId,
  probeManagedOrchestratorConnection,
  publishManagedExtensionHostLocale,
  resolveManagedOrchestratorEntry,
  selectManagedOrchestratorPorts,
  startManagedOrchestrator,
  startManagedOrchestratorWithAuthorizationFence,
  type ManagedOrchestratorRuntime,
  verifyManagedOrchestratorAdoption
} from "./managed-orchestrator.js";
import { DESKTOP_OPERATIONAL_DATABASE_CORRUPTED_EXIT } from "@joko/contracts/desktop-bootstrap";
import { capturePackagedSmokeProcessBirthIdentitySync } from "./packaged-smoke-process-identity.js";
import { readPackagedSmokeTimeout } from "./packaged-smoke-timeout.js";
import { DesktopDevicePeerAgentExecutor } from "./device-peer-agent.js";
import { createDesktopSetupUpdatePort } from "./setup-update-settings-port.js";
import { createDesktopWindowSetupPort } from "./setup-window-behavior-port.js";
import { DesktopDevicePeerAgentLifecycle } from "./device-peer-agent-lifecycle.js";
import { createDesktopHostedAgentDelegate, probeDesktopHostedAgentDelegate } from "./hosted-agent-delegate.js";
import { createAuditedDesktopDevicePeerTerminalPort } from "./device-peer-terminal.js";
import {
  createAuditedDesktopDevicePeerRuntimeExecutables,
  resolveDesktopDevicePeerRuntimeRoot
} from "./device-peer-runtime-executables.js";
import {
  createDesktopRemoteDesktopMainHost,
  closeDesktopRemoteDesktopClipboardWriter,
  refreshDesktopRemoteDesktopLocalNotices,
  readDesktopRemoteDesktopPermissions,
  showDesktopRemoteDesktopPermissionGuide
} from "./remote-desktop-main.js";
import { createDesktopRemoteDesktopControllerDirectory } from "./remote-desktop-controller-directory.js";
import { RemoteDesktopConsentStatus } from "@joko/contracts";
import { RemoteDesktopConsentPromptOwner } from "./remote-desktop-consent-prompt.js";
import { RemoteSettingsNavigation } from "./remote-settings-navigation.js";
import { LocalAgentReviewOwner } from "./local-agent-review.js";
import { desktopRemoteDesktopWindowsHost, verifyPackagedWindowsUpdatePublisher, type DesktopRemoteDesktopWindowsSupport } from "./remote-desktop-windows-host.js";
import type { DesktopRemoteDesktopHost } from "./remote-desktop-host.js";
import { createDesktopRemoteDesktopUdpRetirement } from "./remote-desktop-udp-retirement.js";
import {
  createDesktopRemoteDesktopSettingsStore,
  type DesktopRemoteDesktopSettingsStore
} from "./remote-desktop-settings.js";
import { createLinuxAwayGuard, type LinuxAwayGuard } from "./linux-away-guard.js";
import { createDesktopAwayGuardService, type DesktopAwayGuardService, type DesktopAwayGuardServiceOptions } from "./away-guard-service.js";
import { resolveDesktopRemoteDesktopInputBinary } from "./remote-desktop-input.js";
import { installSleepAware } from "./sleep-aware.js";
import { isAwayGuardAppearance, isAwayGuardDelaySeconds, type AwayGuardState } from "./away-guard.js";
import {
  atomicWritePrivateFile,
  atomicWriteUserSelectedFile,
  captureUserSelectedFile,
  type UserSelectedFileReceipt,
  deletePrivateFile,
  readPrivateFile,
  readRegularFileSnapshot
} from "@joko/device-peer/private-files";
import { materializeDesktopDeepLinkNavigation } from "./portable-deep-link-materialization.js";
import { isPortableSessionSaveRequestId, PortableSessionSave, portableSessionSaveName } from "./portable-session-save.js";
import { NativeFileActionRequests } from "./native-file-action-requests.js";
import { exportProviderShareRoster } from "./provider-share-roster.js";
import { DesktopTaskSharingInvitationBuffer } from "./task-sharing-invitation.js";
import { verifyPackagedSmokeTaskSharing } from "./packaged-smoke-task-sharing.js";
import {
  ExtensionLibraryGestureCoordinator,
  ExtensionLibraryGestureError,
  extensionLibrarySavePortSource,
  parseExtensionLibraryBeginSaveRequest,
  parseExtensionLibraryClipboardRequest,
  parseExtensionLibraryCommitSaveRequest,
  parseExtensionLibraryRevealRequest,
  resolveVerifiedExtensionLibraryFile,
  saveExtensionLibraryFile
} from "./extension-library-gestures.js";
import { installSelectionContextMenu, setSelectionContextMenuLocale } from "./selection-context-menu.js";
import { NativeFileClipboard, type NativeFileActionScope } from "./native-file-clipboard.js";
import { NativeFileOpener } from "./native-file-opener.js";
import { PartnerNetworkHtmlWindows } from "./partner-network-html-preview.js";
import { readNativeDraftFileThumbnail } from "./native-draft-file-thumbnail.js";
import { NATIVE_DRAFT_THUMBNAIL_PNG_BYTES, NATIVE_DRAFT_THUMBNAIL_SIDE } from "@joko/contracts";
import {
  decodeWindowsRegistryOutput,
  isLocalWindowsDrivePath,
  parseWindowsConsoleCodepage,
  WindowsOpenWithApps,
  type WindowsExecutableSnapshot
} from "./windows-open-with-apps.js";
import {
  DesktopOpenWithDocumentAuthority,
  type DesktopOpenWithDocumentOwner
} from "./desktop-open-with-document.js";
import { NativeArtifactSourceRevealer } from "./native-artifact-source-revealer.js";
import { NativeWorkspaceFileSource } from "./native-workspace-file-source.js";
import { showNativeWorkspaceSystemPreview } from "./native-workspace-system-preview.js";
import { NativeWorkspaceDirectoryDownload } from "./native-workspace-directory-download.js";
import { DesktopPersonalDevelopmentHost } from "./personal-development-native-host.js";
import { DesktopInputHandoffHost } from "./input-handoff-native-host.js";
import { getLiveWebContents } from "./live-web-contents.js";
import { DesktopDeviceSshHost } from "./device-ssh-host.js";
import { DesktopVoiceConversationHost } from "./voice-conversation-host.js";
import { DesktopPersonalDevelopmentVersions } from "./personal-development-native-versions.js";
import { personalVersionProfileOverride } from "./personal-development-version-bootstrap.js";
import { resolveManagedArtifactSource, resolveManagedWorkspaceFileSource } from "./managed-artifact-source.js";
import { DesktopCodeHostLogin, parseDesktopCodeHostLoginScope } from "./desktop-code-host-login.js";
import { bundledElectronUpdater, createElectronUpdateDriver } from "./electron-update-driver.js";
import { openLinuxAppImageInstallation } from "./linux-appimage-update.js";
import {
  createDesktopUpdateAutoRelaunchPolicy,
  isDesktopUpdateActivityQuietForAutoRelaunch,
  type DesktopUpdateAutoRelaunchPolicy
} from "./update-auto-relaunch.js";
import { createUpdateRelaunchPresentation, hasUpdateRelaunchPresentation, recordUpdateRelaunchPresentation } from "./update-relaunch-presentation.js";
import { createDesktopUpdateAutoSettingsStore, type DesktopUpdateAutoSettingsStore } from "./update-auto-settings.js";
import {
  createDesktopUpdateChannelSettingsStore,
  type DesktopUpdateChannelSettingsStore
} from "./update-channel-settings.js";
import {
  requestDesktopQuitHandoff,
  requestDesktopUpdateChannelRelaunchHandoff
} from "./update-channel-relaunch.js";
import { readPackagedDesktopUpdateFeeds } from "./update-feed.js";
import { fetchDesktopUpdateManifestVersion } from "./update-manifest.js";
import { createDesktopUpdateService, type DesktopUpdateService } from "./update-service.js";
import { runDesktopUpdateStartupCheck } from "./update-startup.js";
import { createWindowsTrayQuitAction, popUpDesktopTrayMenu, usesJavaScriptTrayMenuPopup } from "./tray-menu.js";
import {
  resolveDesktopRemoteDesktopTrayLabels,
  resolveDesktopRemoteDesktopTrayFailureLabels,
  resolveDesktopTrayMenuLabels,
  resolveDesktopTrayQuitLabels
} from "./i18n/tray-menu.js";
import {
  desktopCloseToTrayFailureLabels,
  desktopMainWindowCloseLabels,
  desktopRuntimeResourceWindowTitle,
  desktopWindowLoadFailureLabels
} from "./i18n/window-lifecycle.js";
import {
  canShowDesktopWindow,
  applyDesktopMainWindowCloseBehavior,
  createDesktopMainWindowCloseController,
  applyPluginWindowVisibility,
  hideWindowToAvailableTray,
  onDesktopWindowClosed,
  readPersistedMainWindowMaximization,
  showWindowFromTray,
  type DesktopMainWindowCloseController
} from "./window-lifecycle.js";
import { installMacMainWindowWidthRecovery, installWindowsMainWindowMaximizeRecovery, planMainWindowStartup } from "./window-maximize-recovery.js";
import {
  loadDesktopWindowWithRecovery,
  recoverDesktopWindowAfterFailure,
  type DesktopWindowLoadFailureAction
} from "./window-load-recovery.js";
import {
  broadcastWindowLayoutReset,
  resetDormantManagedWindowState,
  resetManagedWindowGeometry,
  type ManagedWindowGeometry
} from "./window-layout-reset.js";
import {
  canonicalExternalUrl,
  createNavigationPolicy,
  DESKTOP_APP_ENTRY_URL,
  DESKTOP_APP_ORIGIN,
  DESKTOP_APP_SCHEME,
  globalVoiceOverlayEntryUrl,
  isAllowedGlobalVoiceOverlayNavigation,
  isAllowedExtensionWindowNavigation,
  extensionWindowEntryUrl,
  isAllowedMainFrameNavigation,
  isAllowedPartnerWindowNavigation,
  isAllowedPackagedBundleResource,
  isAllowedPrimaryWindowNavigation,
  isAllowedRuntimeProcessMonitorNavigation,
  isAllowedRendererNetworkUrl,
  isAllowedSessionWindowNavigation,
  isAllowedSessionWindowMetadata,
  partnerWindowEntryUrl,
  sessionWindowRouteHash,
  isSafeExternalUrl,
  isSecureStorageBackend,
  isTrustedIpcSenderIdentity,
  mediaTypeForPath,
  mergeContentSecurityPolicyHeaders,
  resolvePackagedAppResource,
  securePackagedAppScriptResponse,
  runtimeProcessMonitorEntryUrl,
  shouldMergeDesktopFrameContentSecurityPolicy,
  validateCredentialSecret,
  validateProfileId
} from "./security.js";
import { createDesktopEndpointRuntimePreparation, installDesktopEndpointRuntimes, readDesktopEndpointBackends } from './connection-transport.js';
import { DesktopLinkspanHost, DESKTOP_LINKSPAN_CAPTURE } from './linkspan-host.js';

configureNativeTrackpadInput(app.commandLine);

// fileURLToPath(new URL(".", ...)) retains a trailing separator. Normalize it
// once here so the managed-runtime resolver's absolute/canonical input fence
// sees the same path shape in the real Electron entry as it does in tests.
const sourceDirectory = resolve(fileURLToPath(new URL(".", import.meta.url)));
const desktopEndpointRuntimeOptions = { packaged: app.isPackaged, resourcesPath: process.resourcesPath, sourceDirectory };
const desktopEndpointBackends = readDesktopEndpointBackends(desktopEndpointRuntimeOptions);
const prepareDesktopEndpointRuntime = createDesktopEndpointRuntimePreparation(desktopEndpointRuntimeOptions, desktopEndpointBackends);
installDesktopEndpointRuntimes(desktopEndpointRuntimeOptions, prepareDesktopEndpointRuntime);
const developmentUrl = app.isPackaged ? undefined : process.env["JOKO_WEB_DEV_URL"];
const packagedSmokeRequested = process.env["JOKO_DESKTOP_PACKAGED_SMOKE"] === "1";
const packagedSmokeScope = process.env["JOKO_DESKTOP_SMOKE_SCOPE"] ?? "full";
const externalPackagedE2e = packagedSmokeRequested && packagedSmokeScope === "external";
const packagedSmoke = packagedSmokeRequested && !externalPackagedE2e;
if (packagedSmokeRequested && packagedSmokeScope !== "full" && packagedSmokeScope !== "inspector"
  && packagedSmokeScope !== "draft" && packagedSmokeScope !== "external") {
  throw new Error(`Unsupported packaged smoke scope: ${packagedSmokeScope}`);
}
const packagedSmokeTimeoutMs = readPackagedSmokeTimeout(
  process.env["JOKO_DESKTOP_SMOKE_TIMEOUT_MS"],
  packagedSmokeScope
) ?? 90_000;
const packagedSmokeManagedReadyTimeoutMs = Math.min(
  60_000,
  Math.max(30_000, packagedSmokeTimeoutMs - 30_000)
);
const githubActionsPackagedSmoke = packagedSmoke && process.env["GITHUB_ACTIONS"] === "true";
const packagedSmokeConnectOrigin = process.env["JOKO_DESKTOP_SMOKE_CONNECT_ORIGIN"];
const packagedSmokePublicHttpOrigin = process.env["JOKO_DESKTOP_SMOKE_PUBLIC_HTTP_ORIGIN"];
const packagedSmokeProviderOrigin = process.env["JOKO_DESKTOP_SMOKE_PROVIDER_ORIGIN"];
const packagedSmokeClipboardNonce = process.env["JOKO_DESKTOP_SMOKE_CLIPBOARD_NONCE"];
const packagedSmokeResultPath = process.env["JOKO_DESKTOP_SMOKE_RESULT"];
if (packagedSmoke) {
  // Observe once without replacing Electron's original uncaught handler or
  // changing its modal/exit behavior. Keep locations, never error payloads.
  process.once("uncaughtExceptionMonitor", (error, origin) => {
    try {
      const root = `${resolve(sourceDirectory, "..").replace(/\\/gu, "/")}/`;
      const frames: string[] = [];
      for (const line of (typeof error.stack === "string" ? error.stack : "").split("\n").slice(1)) {
        const match = /((?:file:\/\/\/|node:)[^)]+):(\d+):(\d+)\)?$/u.exec(line);
        if (match === null) continue;
        let location = match[1]!;
        if (location.startsWith("file:")) {
          const url = new URL(location);
          if (url.search || url.hash) continue;
          const path = fileURLToPath(url).replace(/\\/gu, "/");
          if (!path.toLowerCase().startsWith(root.toLowerCase())) continue;
          location = `app/${path.slice(root.length)}`;
          if (!/^[A-Za-z0-9_@.+/ -]+\.(?:js|mjs|cjs)$/u.test(location)) continue;
        } else if (!/^node:[A-Za-z0-9_./:-]+$/u.test(location)) continue;
        const frame = `at ${location}:${match[2]}:${match[3]}`;
        if (frame.length <= 240) frames.push(frame);
        if (frames.length === 24) break;
      }
      const name = /^(?:Error|TypeError|RangeError|ReferenceError|SyntaxError|AggregateError|AbortError)$/u.test(error.name) ? error.name : "Error";
      const receipt = JSON.stringify({ version: 1, origin, name, messageOmitted: true, stack: frames.join("\n") });
      if (Buffer.byteLength(receipt, "utf8") > 8 * 1024) return;
      process.stderr.write(`JOKO_DESKTOP_SMOKE_UNCAUGHT_EXCEPTION ${receipt}\n`);
      if (packagedSmokeResultPath !== undefined) writeFileSync(`${packagedSmokeResultPath}.uncaught-exception.json`,
        `${receipt}\n`, { flag: "wx", mode: 0o600 });
    } catch { /* Observation must never replace or rethrow the original failure. */ }
  });
}
interface PackagedSmokeNativeTaskStatusLifecycleReceipt {
  readonly event: "created" | "bounds-requested" | "load-started" | "load-completed" | "load-failed" |
    "show-inactive" | "destroy-requested" | "renderer-gone" | "closed" | "navigation-prevented";
  readonly elapsedMs: number;
  readonly load?: number;
  readonly current?: boolean;
  readonly width?: number;
  readonly height?: number;
  readonly reason?: NativeTaskStatusWindowRetirementReason | "unspecified" | "other" |
    "ERR_ABORTED" | "ERR_INVALID_URL" | "ERR_FAILED" | "ERR_ACCESS_DENIED" |
    "clean-exit" | "abnormal-exit" | "killed" | "crashed" | "oom" | "launch-failed" |
    "integrity-failure" | "memory-eviction";
  readonly exitCode?: number;
}
const packagedSmokeNativeTaskStatusLifecycle = new WeakMap<BrowserWindow, PackagedSmokeNativeTaskStatusLifecycleReceipt[]>();
const packagedSmokeUserData = process.env["JOKO_DESKTOP_SMOKE_USER_DATA"];
const packagedSmokeRequests = new Map<number, {
  readonly method: string; readonly path: string; readonly contents: number;
  readonly started: number; headers: boolean;
}>();
const packagedSmokeRecentRequests: Array<{
  readonly path: string; readonly contents: number; readonly headers: boolean; readonly elapsedMs: number;
  readonly outcome: "completed" | "failed";
}> = [];
function observePackagedSmokeRequest(details: {
  readonly id: number; readonly method: string; readonly url: string; readonly webContentsId?: number | undefined;
}, phase: "start" | "headers" | "completed" | "failed"): void {
  if (!packagedSmoke) return;
  const request = packagedSmokeRequests.get(details.id);
  if (phase === "completed" || phase === "failed") {
    packagedSmokeRequests.delete(details.id);
    if (request !== undefined && /^\/joko\.v1\.(?:ConnectionService\/GetServerInfo|EventService\/GetSnapshot)$/u.test(request.path)) {
      packagedSmokeRecentRequests.push({ path: request.path, contents: request.contents, headers: request.headers,
        elapsedMs: Date.now() - request.started, outcome: phase });
      if (packagedSmokeRecentRequests.length > 64) packagedSmokeRecentRequests.shift();
    }
    return;
  }
  if (phase === "headers") { if (request !== undefined) request.headers = true; return; }
  try {
    const url = new URL(details.url);
    if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname)
      || !/^\/joko\.v1\.[A-Za-z]+Service\/[A-Za-z]+$/u.test(url.pathname) || packagedSmokeRequests.size >= 256) return;
    packagedSmokeRequests.set(details.id, { method: details.method, path: url.pathname,
      contents: details.webContentsId ?? -1, started: Date.now(), headers: false });
  } catch { /* Observe only fixed RPC paths, never arbitrary URLs or headers. */ }
}
if (packagedSmoke && packagedSmokeScope === "full" && process.platform === "win32"
  && (packagedSmokeClipboardNonce === undefined || !/^[0-9a-f]{32}$/u.test(packagedSmokeClipboardNonce))) {
  throw new Error("Packaged Desktop clipboard smoke requires an exact per-run owner nonce.");
}
if (externalPackagedE2e && (packagedSmokeUserData === undefined
  || !isAbsolute(packagedSmokeUserData) || resolve(packagedSmokeUserData) !== packagedSmokeUserData)) {
  throw new Error("Packaged Desktop E2E requires an isolated user-data directory.");
}
let packagedSmokeFailNextMainDocumentRequest = false;
let resolvePackagedSmokeFailedMainDocumentRequest: (() => void) | undefined;
const PACKAGED_SMOKE_FAILED_DOCUMENT_HEADER = "x-joko-packaged-smoke-failed-document";
let resolvePackagedSmokeSecondInstanceIntent: ((intent: DesktopInboundOpenIntent) => void) | undefined;
let packagedSmokeSecondInstanceAwaitingAcknowledgement = false;
let packagedSmokeSecondInstanceDelivery: {
  readonly deliveryOccurrence: number;
  readonly documentOccurrence?: string;
} | undefined;
let packagedSmokeSecondInstanceAcknowledged = false;
const packagedSmokeSecondInstanceIntent = new Promise<DesktopInboundOpenIntent>((resolveIntent) => {
  resolvePackagedSmokeSecondInstanceIntent = resolveIntent;
});
const desktopUpdateFeeds = app.isPackaged && process.platform !== "linux"
  ? readPackagedDesktopUpdateFeeds(process.resourcesPath)
  : { release: undefined, beta: undefined };
const packagedEntryPath = resolve(sourceDirectory, "web", "index.html");
const navigationPolicy = createNavigationPolicy(packagedEntryPath, developmentUrl);
const desktopRemoteDesktopViewerPreferences = createDesktopRemoteDesktopViewerPreferencesStore(
  () => join(app.getPath("userData"), "remote-desktop-viewer-preferences.json")
);
const desktopRemoteDesktopViewers = new DesktopRemoteDesktopViewerWindows({
  ...(packagedSmoke ? { observeNativeCleanup: recordPackagedSmokeNativeCleanup } : {}),
  sourceDirectory, entryUrl: navigationPolicy.developmentUrl ?? DESKTOP_APP_ENTRY_URL,
  navigation: navigationPolicy,
  assertSource: (event, occurrence) => { assertCurrentMainApplicationDocumentSender(event, occurrence); },
  readAuthKey: readCredential, preferences: desktopRemoteDesktopViewerPreferences,
  locale: () => applicationMenuLocale, quitting: () => quitting,
  credentialNative: () => new DesktopRemoteCredentialsNative(),
  onOwnerRetired: () => desktopRemoteDesktopViewerPrewarm.cancel()
});
const desktopMcpApps = new DesktopMcpAppHost({ assertSource: assertTrustedIpcSender, readAuthKey: readCredential, quitting: () => quitting });
const desktopLinkspan = new DesktopLinkspanHost({ assertSource: assertTrustedIpcSender, backends: desktopEndpointBackends,
  prepare: kind => kind === 'http-connect' ? Promise.resolve() : prepareDesktopEndpointRuntime(kind),
  createHost: async kind => {
    if (kind === 'iroh') return (await import('@jokoagent/linkspan-iroh/node')).createIrohBridgeHost();
    if (kind === 'tailcat') return (await import('@jokoagent/linkspan-tailcat/node')).createTailcatBridgeHost();
    return (await import('./http-connect-bridge-host.js')).createDesktopHttpConnectBridgeHost();
  }, quitting: () => quitting });
const nativeTaskStatusDevelopmentPreview = !app.isPackaged &&
  process.env["JOKO_DESKTOP_TASK_STATUS_PREVIEW"] === "1";
const nativeTaskStatusSupported = isNativeTaskStatusAvailable({
  platform: process.platform,
  osRelease: operatingSystemRelease(),
  packaged: app.isPackaged,
  developmentPreviewRequested: nativeTaskStatusDevelopmentPreview
});
const desktopAttentionBadgeSupported = process.platform === "darwin" || process.platform === "win32"
  || process.platform === "linux";
let mainWindow: BrowserWindow | undefined;
const usesUpdateRelaunchPresentation = process.platform === "darwin" && app.isPackaged && !packagedSmoke;
let startupUpdatePresentation: "reading" | "pending" | undefined = usesUpdateRelaunchPresentation ? "reading" : undefined;
let updatePresentationAllowsShow: (() => boolean) | undefined;
let noteMainWindowRestore: (() => void) | undefined;
const desktopRemoteDesktopViewerPrewarm = new DesktopRemoteDesktopViewerPrewarmScheduler<BrowserWindow>({
  isCurrent: (window) => window === mainWindow && !quitting,
  prewarm: () => desktopRemoteDesktopViewers.prewarm()
});
const mainWindowContentsByWindow = new WeakMap<BrowserWindow, WebContents>();
const mainWindowDocuments = new DesktopMainDocumentOccurrenceAuthority<WebContents>(() => randomUUID());
const desktopExtensionOAuth = new DesktopExtensionOAuthHost({ assertSource: assertTrustedIpcSender, readAuthKey: readCredential,
  quitting: () => quitting, isCurrentDocument: (contents, occurrence) => mainWindowDocuments.isCurrent(contents, occurrence), openExternal: openExternalSafely });
const desktopDeepLinkDelivery = new DesktopDeepLinkDeliveryBuffer();
const desktopInboundOpenIntentFence = new DesktopInboundOpenIntentFence();
const desktopTaskSharingInvitations = new DesktopTaskSharingInvitationBuffer();
const desktopNotifications = new DesktopNotificationCoordinator<WebContents>({
  isSupported: () => !packagedSmoke && Notification.isSupported(),
  createNotification: ({ title, body, iconJpeg }) => {
    const image = iconJpeg && nativeImage.createFromBuffer(Buffer.from(iconJpeg));
    const icon = image && !image.isEmpty() ? image.resize({ width: 64, height: 64 }) : undefined;
    return new Notification({ title, body, ...(icon ? { icon } : {}) });
  },
  isApplicationForeground: () => isDesktopApplicationForeground(),
  isPrivateScreen: () => desktopKeepAwakeController?.isPrivacyScreenActive() === true
    || [...capturedDesktopRemoteDesktopHosts].some(host => host.privacyRequested),
  isCurrentOwner: (owner, documentOccurrence) =>
    owner === mainWindow?.webContents && !owner.isDestroyed()
      && mainWindowDocuments.isCurrent(owner, documentOccurrence),
  activateOwner: (owner) => showCurrentMainWindowOwner(owner),
  navigate: (navigation) => navigation.kind === "nativeTask"
    ? macNativeTaskStatusHost?.focusSession(navigation.sessionId, navigation.entryToken)
    : handleDesktopInboundOpenIntent(navigation)
});
let inspectorWindow: BrowserWindow | undefined;
let inspectorWindowOwner: WebContents | undefined;
let inspectorWindowLifecycle: InspectorWindowLifecycle<BrowserWindow, BrowserWindow> | undefined;
let inspectorWindowOccurrence: string | undefined;
interface InspectorWindowEntry {
  readonly window: BrowserWindow;
  readonly owner: BrowserWindow;
  readonly occurrence: string;
  readonly lifecycle: InspectorWindowLifecycle<BrowserWindow, BrowserWindow>;
  readonly frameName: string;
  readonly state: windowStateKeeper.State;
  closing: boolean;
}
const inspectorWindows = new Map<BrowserWindow, InspectorWindowEntry>();
function liveInspectorWindows(): BrowserWindow[] { return [...inspectorWindows.keys()].filter(window => !window.isDestroyed()); }
function syncFirstInspectorWindow(): void {
  const entry = inspectorWindows.values().next().value as InspectorWindowEntry | undefined;
  inspectorWindow = entry?.window; inspectorWindowOwner = entry?.owner.webContents;
  inspectorWindowLifecycle = entry?.lifecycle; inspectorWindowOccurrence = entry?.occurrence;
}
let runtimeProcessMonitorWindow: BrowserWindow | undefined;
let runtimeProcessMonitorOwnerWindow: BrowserWindow | undefined;
let releaseRuntimeProcessMonitorOwnerLifecycle: (() => void) | undefined;
let runtimeProcessMonitorFocusOwnerOnClose = false;
let runtimeProcessMonitorOpenTail: Promise<void> = Promise.resolve();
const runtimeProcessMonitorBroker = new RuntimeProcessMonitorBroker<WebContents>({
  onTimeout: (target, response) => {
    if (target.isDestroyed() || runtimeProcessMonitorBroker.binding?.monitorEndpoint !== target ||
      !isRuntimeProcessMonitorNavigation(target.getURL())) return;
    try { target.send(DESKTOP_CHANNELS.runtimeProcessDiagnosticsResponse, response); } catch { /* The document retired after validation. */ }
  }
});
const runtimeProcessMonitorRetirementAcknowledgements =
  new RuntimeProcessMonitorRetirementAcknowledgements<WebContents>();
const desktopRuntimeProcessSampler = new DesktopRuntimeProcessSampler({
  getMetrics: () => app.getAppMetrics(),
  describeRenderer: describeDesktopRuntimeRenderer
});
let globalVoiceOverlayWindow: BrowserWindow | undefined;
let globalVoiceShortcutRecoveryFailurePending = false;
type GlobalVoiceInputSource = "shortcut" | "hardware";
type GlobalVoiceStartMode = "start" | "retry" | "replay";
let globalVoiceActiveGeneration: number | undefined;
let globalVoiceStatus: DesktopGlobalVoiceStatus = Object.freeze({ state: "idle", generation: "0" });
let globalVoiceRetry: {
  readonly source: GlobalVoiceInputSource;
  readonly failedGeneration: number;
} | undefined;
let globalVoiceCommitFence: {
  readonly replay: boolean;
  readonly generation: number;
  state: "open" | "pending" | "consumed";
} | undefined;
let globalVoiceCancellingGeneration: number | undefined;
let globalVoiceExitAdmissionClosed = false;
const globalVoiceStartModes = new Map<number, GlobalVoiceStartMode>();
let globalVoiceShortcutPressLease: VoicePressLease<GlobalVoiceInputSource> | undefined;
let globalVoiceHardwarePressLease: VoicePressLease<GlobalVoiceInputSource> | undefined;
const globalVoiceStopWaiters = new Map<number, {
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
  readonly timeout: NodeJS.Timeout;
}>();
const globalVoiceInputLease = new SourceAwareVoiceLease<GlobalVoiceInputSource>({
  backend: {
    start: (request) => startGlobalVoiceInputLease(request.generation, request.source),
    stop: (request) => stopGlobalVoiceInputLease(request.generation, request.source, request.reason)
  }
});
const externalTextInsertionCoordinator = new ExternalTextInsertionCoordinator();
let desktopSystemFrontmostInput: ReturnType<typeof createPlatformSystemFrontmostInput> | undefined;
let nativeFrontmostHelper: ReturnType<typeof loadNativeSystemFrontmostInput>;
const macShortcutVoicePasteTarget = new MacShortcutVoicePasteTarget(
  () => {
    const input = getDesktopSystemFrontmostInput();
    return input.status === "available" ? input.runner : undefined;
  },
  captureMacShortcutApplicationTarget
);
const GLOBAL_VOICE_APPLICATION_SHORTCUT_RECORDING_SUSPENSION = "application-shortcut-recording";
const GLOBAL_VOICE_NATIVE_CAPTURE_SUSPENSION = "native-shortcut-capture";
const globalVoiceNativeShortcut = new NativeVoiceShortcutListener({
  platform: process.platform,
  binaryPath: resolveNativeVoiceShortcutBinaryPath({
    packaged: app.isPackaged,
    platform: process.platform,
    resourcesPath: process.resourcesPath,
    sourceDirectory
  }),
  onPhase: handleNativeGlobalVoiceShortcutPhase,
  onCaptureKeys: (keys) => {
    for (const contents of globalVoiceShortcutCaptureSubscriptions.subscribers()) {
      if (contents.isDestroyed()) {
        globalVoiceShortcutCaptureSubscriptions.stop(contents);
        continue;
      }
      contents.send(DESKTOP_CHANNELS.globalVoiceShortcutCaptureKeys, keys);
    }
  },
  onMouseUp: handleNativeSessionDragMouseUp,
  onRestartLimitReached: handleGlobalVoiceShortcutRestartLimit
});
const globalVoiceShortcutCaptureSubscriptions = new NativeVoiceShortcutCaptureSubscriptions<WebContents>(
  globalVoiceNativeShortcut,
  {
    beforeStart: () => suspendShortcutsForRecording(GLOBAL_VOICE_NATIVE_CAPTURE_SUSPENSION),
    afterStop: () => {
      void restoreShortcutsAfterRecording(GLOBAL_VOICE_NATIVE_CAPTURE_SUSPENSION);
      void globalVoiceShortcutRecovery.request();
    }
  }
);
const globalVoiceNativeRegistration = new NativeVoiceShortcutRegistration(globalVoiceNativeShortcut);
const globalVoiceElectronShortcut = new DesktopGlobalShortcutRegistration({
  isRegistered: (accelerator) => globalShortcut.isRegistered(accelerator),
  register: (accelerator, callback) => globalShortcut.register(accelerator, callback),
  unregister: (accelerator) => globalShortcut.unregister(accelerator)
});
const globalVoiceShortcutBinding = new DesktopGlobalVoiceShortcutBinding({
  platform: process.platform,
  nativeRegistration: globalVoiceNativeRegistration,
  electronRegistration: globalVoiceElectronShortcut,
  nativeTargetAvailable: (shortcut, platform) => nativeVoiceShortcutTarget(shortcut, platform) !== undefined,
  nativeReservationAccelerator: nativeVoiceShortcutReservationAccelerator,
  electronAccelerator: desktopGlobalVoiceAccelerator,
  onElectronTrigger: activateGlobalVoiceShortcut,
  onNativeReservationTrigger: reserveMacGlobalVoiceFunctionKey
});
const waylandDesktop = waylandSession(process.platform, process.env);
const waylandVoice = waylandDesktop && new WaylandVoiceShortcut({
  ...waylandDesktop,
  stateFile: () => join(app.getPath("userData"), "wayland-voice.v1.json"),
  open: (trigger, restore) => openVoicePortal(app.isPackaged ? process.resourcesPath : sourceDirectory,
    trigger, restore, applicationMenuLocale === "zh-CN" ? "zh-CN" : "en"),
  phase: handleNativeGlobalVoiceShortcutPhase,
  canActivate: () => !globalVoiceShortcutRecordingActive() && powerMonitor.getSystemIdleState(1) !== "locked",
  changed: status => {
    for (const window of applicationWindows()) {
      const contents = getLiveWebContents(window);
      if (contents && isTrustedApplicationContents(contents)) contents.send(DESKTOP_CHANNELS.waylandVoiceChanged, status);
    }
  }
});
const globalVoiceShortcutRecovery = new GlobalVoiceShortcutRecovery({
  platform: process.platform,
  getTarget: pendingGlobalVoiceShortcutRecoveryTarget,
  preflight: async () => {
    const status = await globalVoiceNativeShortcut.inputMonitoringStatus();
    return status === "granted" || status === "denied" ? status : "unknown";
  },
  register: recoverGlobalVoiceShortcut,
  onFailure: recordGlobalVoiceShortcutRecoveryFailure,
  onRecovered: completeGlobalVoiceShortcutRecovery
});
const globalVoiceSystemAudio = new SystemAudioMuteGuard<number | object>(createSystemAudioMuteBackend());
let globalVoiceMuteSystemAudio = true;
let globalVoiceSystemAudioOwner: number | undefined;
let globalVoiceSystemAudioOwnerSequence = 0;
let managedMainWindowState: windowStateKeeper.State | undefined;
const inspectorGeometry = new WeakMap<BrowserWindow, MainInspectorGeometry>();
let managedRuntimeProcessMonitorWindowState: windowStateKeeper.State | undefined;
const sessionWindows = new SessionWindowRegistry<BrowserWindow, WebContents>();
const sessionMetadataFrames = new WeakMap<WebContents, WebContents["mainFrame"]>();
let conversationFocusOrder = 0;
const taskWindowLastFocus = new WeakMap<BrowserWindow, number>();
const partnerWindows = new Map<WebContents, { readonly window: BrowserWindow; owner: DesktopPartnerWindowOwner; lastFocus: number }>();
const extensionWindows = new Map<string, BrowserWindow>();
const extensionWindowIdsByContents = new Map<WebContents, DesktopExtensionWindowOwner>();
interface DedicatedHardwareCatalogOwner {
  readonly contents: WebContents;
  readonly documentOccurrence: string;
}
interface DedicatedHardwarePreviewOwner {
  readonly contents: WebContents;
  readonly previewOccurrence: string;
}
type NativeGamepadClientOwner = DesktopNativeGamepadDocumentOwner<WebContents>;
type DedicatedHardwareControllerOwner = DedicatedHardwarePreviewOwner | DedicatedHardwareCatalogOwner;
let dedicatedHardwareController: DedicatedHardwareMainController<DedicatedHardwareControllerOwner> | undefined;
let dedicatedHardwareCatalogOwner: DedicatedHardwareCatalogOwner | undefined;
let dedicatedHardwarePrimaryVisible = false;
let dedicatedHardwareActions: DedicatedHardwareMainActionRuntime<BrowserWindow> | undefined;
let dedicatedHardwareSystemVoiceController: SystemFrontmostVoiceController | undefined;
const dedicatedHardwareTaskFocusFence = new DedicatedHardwareTaskFocusFence<WebContents>();
const dedicatedHardwareWindowLifecycles = new WeakMap<WebContents, {
  readonly retire: () => void;
  readonly currentPreviewOwner: () => DedicatedHardwarePreviewOwner;
}>();
const downloadBlockedSessions = new WeakSet<Electron.Session>();
let dedicatedHardwarePowerLifecycleInstalled = false;
const dedicatedHardwareInputSuspensions = new Set<"sleep" | "lock">();
const dedicatedHardwarePermissionRecovery = createDedicatedHardwarePermissionRecovery({
  platform: process.platform,
  openSettings: async () => {
    await shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent");
    return true;
  },
  retry: () => {
    const controller = dedicatedHardwareController;
    if (controller === undefined) return;
    const state = controller.snapshot();
    const model = DEDICATED_HARDWARE_MODEL_IDS.find((candidate) =>
      state.models[candidate].settings.enabled && state.models[candidate].reason === "permission-required");
    if (model !== undefined) controller.probe(model);
  }
});
let nativeGamepadRuntime: NativeGamepadRuntime<NativeGamepadClientOwner> | undefined;
let desktopMenuBar: DesktopMenuBar | undefined;
let quotaTray: QuotaTrayHost | undefined;
const desktopSetupAppearance = new DesktopSetupAppearanceHost(() => {
  const occurrence = currentMainWindowDocumentOccurrence();
  return mainWindow && !mainWindow.isDestroyed() && occurrence ? { contents: mainWindow.webContents, occurrence } : undefined;
});
const nativeGamepadDocuments = new DesktopNativeGamepadDocumentAuthority<WebContents>(
  () => randomUUID(),
  (owner) => nativeGamepadRuntime?.retireClient(owner)
);
const nativeGamepadWindowLifecycles = new WeakMap<WebContents, { readonly retire: () => void }>();
const pageSearchTokensByContents = new WeakMap<WebContents, Map<number, number>>();
const pageSearchResultBindings = new WeakSet<WebContents>();
const extensionWindowStates = new Map<string, windowStateKeeper.State>();
const nativeTaskStatusVisibleSessionsByContents = new Map<WebContents, readonly string[]>();
const sessionDragNativeResultFence = new SessionDragNativeResultFence<
  BrowserWindow,
  { readonly opened: true }
>();
const sessionDragPreviewCoordinator = new SessionDragPreviewCoordinator<BrowserWindow>({
  getCursorPoint: () => screen.getCursorScreenPoint(),
  getWorkArea: (point) => screen.getDisplayNearestPoint(point).workArea,
  getVisibleApplicationBounds: visibleSessionDragTargetBounds,
  onStop: () => globalVoiceNativeShortcut.disarmSessionDragRelease()
});
let tray: Tray | undefined;
let trayInitialization: Promise<void> | undefined;
let packagedSmokeTrayVerificationActive = false;
let runtimeTrayIcon: NativeImage | undefined;
let trayContextMenu: Menu | undefined;
const activeTrayContextMenus = new Set<Menu>();
let quitting = false;
let activeDiscoveryScan: Promise<readonly DesktopDiscoveredNode[]> | undefined;
let activeDiscoveryAbort: AbortController | undefined;
let managedOrchestratorRuntime: ManagedOrchestratorRuntime | undefined;
let managedOrchestratorConnection: DesktopManagedOrchestratorConnection | undefined;
const desktopCodeHostLogin = new DesktopCodeHostLogin((scope, signal) => managedDesktopHostAuthority(scope.profileId, scope.serverId, signal));
let managedOrchestratorRecoveryTarget: DesktopManagedOrchestratorConnection | undefined;
let managedOrchestratorExplicitlyLoggedOut = false;
let managedOrchestratorStatus: DesktopManagedOrchestratorStatus = process.env["JOKO_DESKTOP_MANAGED_ORCHESTRATOR"] === "0"
  ? { state: "disabled" }
  : { state: "starting" };
let managedOrchestratorInitialization: Promise<DesktopManagedOrchestratorStatus> | undefined;
const requestWindowsTrayQuit = createWindowsTrayQuitAction({
  getRuntime: () => managedOrchestratorRuntime,
  isQuitting: () => quitting || managedOrchestratorExitFence.shutdownStarted,
  probeActivity: probeCurrentManagedRuntimeActivity,
  confirmQuit: async () => {
    const labels = resolveDesktopTrayQuitLabels(applicationMenuLocale);
    const result = await dialog.showMessageBox({
      type: "warning",
      title: labels.title,
      message: labels.title,
      detail: labels.detail,
      buttons: [labels.cancel, labels.quit],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    });
    return result.response === 1;
  },
  quit: () => app.quit()
});
let desktopDevicePeerAgentLifecycle: DesktopDevicePeerAgentLifecycle | undefined;
let desktopRemoteDesktopSettings: DesktopRemoteDesktopSettingsStore | undefined;
let macScreenGuardMenu: (() => Electron.MenuItemConstructorOptions) | undefined;
let desktopAwayGuard: DesktopAwayGuardService | undefined;
let linuxAwayGuard: LinuxAwayGuard | undefined;
let desktopRemoteDesktopHost: DesktopRemoteDesktopHost | undefined;
const capturedDesktopRemoteDesktopHosts = new Set<DesktopRemoteDesktopHost>();
let managedDocumentWatch: { abort: AbortController; current: () => boolean; notices: DesktopSetupCredentialNotices } | undefined;
let desktopRemoteDesktopBroadcastGeneration = 0;
let desktopRemoteDesktopWindowsSupport: DesktopRemoteDesktopWindowsSupport | undefined;
let desktopRemoteDesktopWindowsSupportGeneration = 0;
let desktopRemoteDesktopWindowsSetupBusy = false;
const managedOrchestratorExitFence = createManagedExitFence({
  getInitialization: () => managedOrchestratorInitialization,
  clearInitialization: (initialization) => {
    if (managedOrchestratorInitialization === initialization) managedOrchestratorInitialization = undefined;
  },
  getRuntime: () => managedOrchestratorRuntime,
  stopRuntime: (runtime) => runtime.stop(),
  clearRuntime: (runtime) => {
    if (managedOrchestratorRuntime === runtime) managedOrchestratorRuntime = undefined;
  }
});
let packagedSmokeFinishing = false;
let packagedSmokeLateNativeCallbackCount = 0;
let preferredSystemLocale: DesktopSystemLocale = "en";
let applicationMenuLocale: DesktopLocale = "en";
let managedExtensionHostLocale: DesktopLocale | undefined;
let managedExtensionHostLocaleSequence = 0n;
let desktopRemoteDesktopDark: boolean | undefined;
let desktopWindowAppearance: Awaited<ReturnType<typeof openDesktopWindowAppearance>> | undefined;
const applicationMenuConfigurationState = createMacApplicationMenuConfigurationState({
  shortcutRecording: false,
  newSessionAccelerator: "Command+N",
  openSettingsAccelerator: "Command+,",
  toggleSidebarAccelerator: "Command+B"
});
const applicationMenuShortcutRecordingLeases = new ApplicationMenuShortcutRecordingLeases<number>();
let currentWindowZoomFactor = 1;
let desktopUpdateService: DesktopUpdateService | undefined;
let desktopUpdateAutoSettings: DesktopUpdateAutoSettingsStore | undefined;
let desktopUpdateChannelSettings: DesktopUpdateChannelSettingsStore | undefined;
let desktopKeepAwakeSettings: PortableKeepAwakeSettingsStore | undefined;
let desktopKeepAwakeController: DesktopKeepAwakeController | undefined;
let desktopKeepAwakeCoordinator: DesktopKeepAwakeSettingsCoordinator | undefined;
let desktopWindowInteractionSettings: DesktopWindowInteractionSettingsStore | undefined;
let desktopMainWindowCloseSettings: DesktopMainWindowCloseSettingsStore | undefined;
let desktopWallpaperStore: DesktopWallpaperStore | undefined;
let desktopDockIcon: DesktopDockIcon | undefined;
let desktopAppPresence: DesktopAppPresence | undefined;
function restoreDesktopAppPresence(): void { desktopAppPresence?.request(); }
function refreshDesktopDockIcon(restore = false): void {
  if (!desktopDockIcon || !desktopWallpaperStore || !desktopWindowAppearance || quitting) return;
  void desktopDockIcon.refresh(desktopWallpaperStore.get().appIcon ?? "default", desktopWindowAppearance.theme(),
    nativeTheme.shouldUseDarkColors, restore).catch(() => {
    console.warn("The desktop Dock icon could not be applied.");
  });
}
let mainWindowCloseController: DesktopMainWindowCloseController | undefined;
let desktopNativeTaskStatusSettings: DesktopNativeTaskStatusSettingsStore | undefined;
let desktopNativeTaskStatusLayoutSettings: DesktopNativeTaskStatusLayoutSettingsStore | undefined;
let macNativeTaskStatusHost: MacNativeTaskStatusHost | undefined;
let nativeTaskStatusDisplayRefresh: (() => void) | undefined;
let removeNativeTaskStatusPowerListeners: (() => void) | undefined;
let nativeTaskStatusProjectionRevision = 0;
const nativeTaskStatusSuspensions = new Set<"sleep" | "lock">();
const nativeTaskStatusRequestedRevision = new WeakMap<WebContents, number>();
const NATIVE_TASK_STATUS_DOCUMENT_SCHEME = "joko-task-status-document";
const nativeTaskStatusDocuments = new Map<string, string>();
let desktopAttentionBadgeController: DesktopAttentionBadgeController | undefined;
let microphoneLifecycleInstalled = false;
let providerModelPowerLifecycleInstalled = false;
const providerModelRefreshHostLifecycle = createProviderModelRefreshHostLifecycle({
  publish: broadcastProviderModelRefreshLifecycle
});
let desktopUpdateChannelChangePending = false;
let desktopUpdateChannelRelaunch: Promise<DesktopUpdateRelaunchResult> | undefined;
let desktopUpdateChannelQuitHandoffPending = false;
let desktopUpdateNativeInstallQuitHandoffPending = false;
let desktopCompleteExitQuitHandoffPending = false;
let desktopPersonalVersionQuitHandoffPending = false;
let desktopPersonalDevelopmentHost: DesktopPersonalDevelopmentHost | undefined;
let desktopInputHandoffHost: DesktopInputHandoffHost | undefined;
let desktopVoiceConversationHost: DesktopVoiceConversationHost | undefined;
const desktopDeviceSshHost = new DesktopDeviceSshHost({ readAuthKey: readCredential,
  readHostKey: readDesktopDevicePeerAgentRouteAuthorization, isAuthorityCurrent: isDesktopDevicePeerAgentAuthorityCurrent });
const desktopVoiceDocuments = new WeakMap<WebContents, Set<string>>();
let desktopCompleteExit: Promise<void> | undefined;
let desktopUpdateAutoRelaunchPolicy: DesktopUpdateAutoRelaunchPolicy | undefined;
let desktopUpdateAutoRelaunchPolicyInitialization: Promise<void> | undefined;
let desktopUpdateLifecycleDisposed = false;
type DesktopUpdateStartupPhase =
  | { readonly kind: "checking" }
  | { readonly kind: "ready"; readonly version: string }
  | { readonly kind: "download-failed" };
let desktopUpdateStartupPhase: DesktopUpdateStartupPhase | undefined;
let desktopUpdateStartupCheck: Promise<void> | undefined;
const desktopQuitBlockedListeners = new Set<() => void>();
const volatileCredentials = new Map<string, string>();
const credentialChangeListeners = new Set<(profile: string) => void>();
function notifyCredentialChange(profile: string) {
  desktopDeviceSshHost.retire(profile);
  for (const listener of credentialChangeListeners) listener(profile);
}
const credentialDecryptCache = new CredentialDecryptCache();
const MAXIMUM_ATTACHMENT_BYTES = 64 * 1024 * 1024;
const MAXIMUM_ATTACHMENT_BATCH_BYTES = 256 * 1024 * 1024;
const MAXIMUM_ATTACHMENT_FILES = 32;
const MAXIMUM_NATIVE_FILE_BYTES = 256 * 1024 * 1024;
let nativeFileClipboard: NativeFileClipboard | undefined;
let nativeFileOpener: NativeFileOpener | undefined;
const roomHtmlWindows = new PartnerNetworkHtmlWindows();
app.once("quit", () => roomHtmlWindows.closeAll());
let nativeArtifactSourceRevealer: NativeArtifactSourceRevealer | undefined;
let nativeWorkspaceFileSource: NativeWorkspaceFileSource | undefined;
let nativeWorkspaceDirectoryDownload: NativeWorkspaceDirectoryDownload | undefined;
let windowsOpenWithApps: WindowsOpenWithApps | undefined;
const nativeFileActionScopes = new WeakMap<WebContents, NativeFileActionScope>();
const rosterExports = new NativeFileActionRequests<boolean>();
const desktopPerformanceRecording = new DesktopPerformanceRecording(
  contentTracing, () => app.getPath("temp"), () => join(app.getPath("userData"), "performance-recordings"),
  (file) => shell.showItemInFolder(file)
);
let desktopRegionCapture: DesktopRegionCapture | undefined;
let desktopRegionCaptureOwner: RegionCaptureNode | undefined;
let registeredRegionCaptureShortcut: string | undefined;
let selectedRegionCaptureShortcut: string | null | undefined;
const portableSessionSave = new PortableSessionSave();
type DesktopOpenWithDocumentOwnerForWindow = DesktopOpenWithDocumentOwner<WebContents>;
const desktopOpenWithDocuments = new DesktopOpenWithDocumentAuthority<WebContents>(
  () => randomUUID(),
  (owner: DesktopOpenWithDocumentOwnerForWindow) => {
    windowsOpenWithApps?.retireDocument(owner.occurrence);
    nativeFileOpener?.retireScope(owner.occurrence);
  }
);
const desktopOpenWithWindowLifecycles = new WeakMap<WebContents, { readonly retire: () => void }>();
const extensionLibraryGestures = new ExtensionLibraryGestureCoordinator<WebContents>();
const extensionLibraryGestureScopes = new WeakSet<WebContents>();
const TRAY_ICON_DATA_URL_PREFIX = "data:image/png;base64,";
const MAXIMUM_TRAY_ICON_DATA_URL_LENGTH = 512 * 1024;
const EXPECTED_TRAY_ICON_SIZE = 256;
const PNG_SIGNATURE_HEX = "89504e470d0a1a0a";
const MAIN_WINDOW_DEFAULT_GEOMETRY = Object.freeze({ width: 1280, height: 800 });
const SESSION_WINDOW_DEFAULT_GEOMETRY = Object.freeze({ width: 1100, height: 760 });
const EXTENSION_WINDOW_DEFAULT_GEOMETRY = Object.freeze({ width: 1040, height: 720 });
const INSPECTOR_WINDOW_DEFAULT_GEOMETRY = Object.freeze({ width: 520, height: 860 });
const RUNTIME_PROCESS_MONITOR_WINDOW_DEFAULT_GEOMETRY = Object.freeze({ width: 580, height: 520 });
const EXTENSION_WINDOW_STATE_PREFIX = "extension-window-state-";
const MAXIMUM_EXTENSION_WINDOWS = 32;
const MAIN_WINDOW_STATE_FILE = "window-state.json";
const INSPECTOR_WINDOW_STATE_FILE = "inspector-window-state.json";
const RUNTIME_PROCESS_MONITOR_WINDOW_STATE_FILE = "runtime-process-monitor-window-state.json";
const WINDOWS_ATTENTION_OVERLAY_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="#e5484d"/><circle cx="8" cy="8" r="3" fill="#ffffff"/></svg>';

// Must be registered before Electron's ready event. This gives the packaged UI
// a stable, non-opaque origin without granting it CSP bypass or service workers.
protocol.registerSchemesAsPrivileged([{
  scheme: DESKTOP_APP_SCHEME,
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    corsEnabled: true,
    codeCache: true
  }
}, {
  scheme: DESKTOP_WALLPAPER_SCHEME,
  privileges: { standard: true, secure: true, stream: true }
}, {
  scheme: MCP_APP_SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true }
}, {
  scheme: NATIVE_TASK_STATUS_DOCUMENT_SCHEME,
  privileges: { standard: true, secure: true }
}]);

const desktopUserDataDirectory = personalVersionProfileOverride() ?? resolveDesktopUserDataDirectory({
  packaged: app.isPackaged,
  appDataDirectory: app.getPath("appData"),
  packagedSmoke: packagedSmokeRequested,
  ...(packagedSmokeUserData === undefined ? {} : {
    packagedSmokeDirectory: packagedSmokeUserData
  })
});
if (desktopUserDataDirectory !== undefined) {
  app.setPath("userData", prepareDesktopUserDataDirectory(desktopUserDataDirectory));
}
installWindowsApplicationIdentity(process.platform, (applicationId) => app.setAppUserModelId(applicationId));
registerDesktopDeepLinkProtocolClient();
const desktopOpenIntentIngress = bindDesktopOpenIntentIngress({
  platform: process.platform,
  source: {
    listenOpenUrl: (listener) => { app.on("open-url", listener); },
    listenOpenFile: (listener) => { app.on("open-file", listener); },
    listenSecondInstance: (listener) => { app.on("second-instance", listener); }
  },
  dispatch: (intent, source) => {
    handleDesktopInboundOpenIntent(intent, source);
  },
  showMainWindow
});
recordPackagedSmokeProgress("module_loaded");

if (!app.requestSingleInstanceLock()) {
  recordPackagedSmokeProgress("single_instance_denied");
  app.quit();
} else {
  recordPackagedSmokeProgress("single_instance_acquired");
  desktopOpenIntentIngress.activateSingleInstance(process.argv);
  app.on("before-quit", (event) => {
    desktopCodeHostLogin.retire();
    desktopPersonalDevelopmentHost?.close();
    desktopInputHandoffHost?.close();
    desktopVoiceConversationHost?.close();
    desktopDeviceSshHost.close();
    nativeFileClipboard?.cancelPending();
    nativeFileOpener?.cancelPending();
    windowsOpenWithApps?.cancelPending();
    nativeArtifactSourceRevealer?.cancelPending();
    nativeWorkspaceFileSource?.cancelPending();
    nativeWorkspaceDirectoryDownload?.cancelPending();
    mainWindowCloseController?.cancelPending();
    quitting = true;
    desktopRemoteDesktopViewerPrewarm.cancel();
    // Route authority ends at quit admission, before renderer beforeunload can
    // delay or cancel the later managed-runtime handoff.
    desktopDevicePeerAgentLifecycle?.shutdown();
    activeDiscoveryAbort?.abort();
    sessionDragPreviewCoordinator.dispose();
    sessionDragNativeResultFence.dispose();
    // These three paths already own a bounded/native quit handoff. Let their
    // second-stage app.quit proceed without recursively starting complete exit.
    if (desktopUpdateChannelQuitHandoffPending || desktopUpdateNativeInstallQuitHandoffPending ||
      desktopCompleteExitQuitHandoffPending || desktopPersonalVersionQuitHandoffPending) return;
    event.preventDefault();
    // A channel/native apply operation may already own the managed-exit fence
    // while it is still stopping Orchestrator. Refuse an unrelated quit until that
    // operation either enters its explicit handoff or recovers.
    if (desktopUpdateChannelRelaunch !== undefined || desktopUpdateService?.isRelaunching() === true) {
      quitting = false;
      reconcileDesktopDevicePeerAgentLifecycle();
      return;
    }
    if (desktopCompleteExit !== undefined) return;
    const operation = performDesktopCompleteExit().finally(() => {
      if (desktopCompleteExit === operation) desktopCompleteExit = undefined;
    });
    desktopCompleteExit = operation;
  });
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") ensureTray();
  });
  app.on("activate", () => {
    showMainWindow();
    restoreDesktopAppPresence();
    refreshDesktopDockIcon(true);
    void globalVoiceShortcutRecovery.request();
  });
  app.on("browser-window-focus", () => {
    const observe = admitPackagedSmokeLateNativeCallback();
    if (observe) recordPackagedSmokeLateNativePhase("late_native_focus_entered");
    desktopAttentionBadgeController?.setForeground(true);
    macNativeTaskStatusHost?.setApplicationFocused(true);
    providerModelRefreshHostLifecycle.syncApplicationFocused(isProviderModelApplicationForeground());
    void globalVoiceShortcutRecovery.request();
    dedicatedHardwarePermissionRecovery.applicationFocused();
    if (observe) recordPackagedSmokeLateNativePhase("late_native_focus_returned");
  });
  app.on("browser-window-blur", () => {
    setImmediate(() => {
      const observe = admitPackagedSmokeLateNativeCallback();
      if (observe) recordPackagedSmokeLateNativePhase("late_native_blur_entered");
      const foreground = isDesktopApplicationForeground();
      if (observe) recordPackagedSmokeLateNativePhase("late_native_blur_foreground_checked");
      desktopAttentionBadgeController?.setForeground(foreground);
      if (observe) recordPackagedSmokeLateNativePhase("late_native_blur_attention_returned");
      macNativeTaskStatusHost?.setApplicationFocused(foreground);
      providerModelRefreshHostLifecycle.syncApplicationFocused(isProviderModelApplicationForeground());
      if (observe) recordPackagedSmokeLateNativePhase("late_native_blur_returned");
    });
  });
  // The renderer and an update handoff may both cancel quit. Keep reusable
  // Desktop hosts and window ownership alive through those attempts.
  app.once("quit", () => {
    desktopAppPresence?.dispose();
    desktopDockIcon?.retire();
    desktopRemoteDesktopViewers.dispose();
    dedicatedHardwareTaskFocusFence.clear();
    dedicatedHardwareActions?.cancelAll("suspended");
    dedicatedHardwareActions = undefined;
    const hardwareController = dedicatedHardwareController;
    dedicatedHardwareController = undefined;
    void hardwareController?.dispose().catch(() => undefined);
    void desktopDevicePeerAgentLifecycle?.dispose();
    nativeFileClipboard?.dispose();
    nativeFileOpener?.dispose();
    windowsOpenWithApps?.dispose();
    nativeArtifactSourceRevealer?.dispose();
    nativeWorkspaceFileSource?.dispose();
    globalVoiceShortcutRecovery.dispose();
    unregisterVoiceAndAwayGuardShortcuts();
    unregisterRegionCaptureShortcut();
    desktopRegionCapture?.dispose();
    stopGlobalVoiceShortcutCapture();
    const globalVoiceRecording = globalVoiceInputLease.snapshot();
    if (globalVoiceRecording.state !== "idle") {
      sendGlobalVoiceCommand({
        type: "cancel",
        generation: globalVoiceGenerationValue(globalVoiceRecording.generation)
      });
      resetGlobalVoicePresentation(globalVoiceRecording.generation);
    } else {
      resetGlobalVoicePresentation();
    }
    for (const [generation, waiter] of globalVoiceStopWaiters) {
      globalVoiceStopWaiters.delete(generation);
      clearTimeout(waiter.timeout);
      waiter.reject(new Error("Application is quitting."));
    }
    globalVoiceNativeShortcut.dispose();
    globalVoiceSystemAudioOwner = undefined;
    void globalVoiceSystemAudio.releaseAll().catch(() => undefined);
    destroyGlobalVoiceOverlay();
    sessionDragPreviewCoordinator.dispose();
    sessionDragNativeResultFence.dispose();
    desktopKeepAwakeController?.release();
    destroyRuntimeProcessMonitorWindow();
    destroyExtensionWindows();
    destroySessionWindows();
    nativeTaskStatusVisibleSessionsByContents.clear();
    removeNativeTaskStatusPowerListeners?.();
    removeNativeTaskStatusPowerListeners = undefined;
    macNativeTaskStatusHost?.dispose();
    macNativeTaskStatusHost = undefined;
    void desktopMenuBar?.dispose().catch(() => undefined);
    if (nativeTaskStatusDisplayRefresh !== undefined) {
      screen.removeListener("display-added", nativeTaskStatusDisplayRefresh);
      screen.removeListener("display-removed", nativeTaskStatusDisplayRefresh);
      screen.removeListener("display-metrics-changed", nativeTaskStatusDisplayRefresh);
      nativeTaskStatusDisplayRefresh = undefined;
    }
    desktopAttentionBadgeController?.dispose();
    desktopAttentionBadgeController = undefined;
    desktopNotifications.dispose();
    // Let a channel relaunch or native install complete its own exit handoff.
    if (!desktopUpdateChannelQuitHandoffPending && !desktopUpdateNativeInstallQuitHandoffPending) {
      disposeDesktopUpdateLifecycle();
    }
    desktopLinkspan.dispose();
  });

  // Do not top-level await Electron readiness from the ESM entry module. On
  // some packaged hosts Electron waits for entry-module evaluation before it
  // advances the ready lifecycle, which deadlocks both normal startup and the
  // packaged smoke before `app_ready` can ever be observed.
  void app.whenReady().then(async () => {
    recordPackagedSmokeProgress("app_ready");
    if (startupUpdatePresentation === "reading") {
      const shouldRestore = await hasUpdateRelaunchPresentation(updatePresentationPath(), app.getVersion(), Date.now()).catch(() => false);
      startupUpdatePresentation = shouldRestore ? "pending" : undefined;
    }
    registerPackagedAppProtocol();
    initializeDesktopUpdateChannelSettings();
    await requireDesktopUpdateChannelSettings().initialize();
    await initializeDesktopUpdateService();
    initializeDesktopUpdateAutoSettings();
    initializeDesktopAttentionBadge();
    await initializeDesktopWindowInteractionSettings();
    if (process.platform === "win32" || process.platform === "darwin") {
      desktopWindowAppearance = await openDesktopWindowAppearance(join(app.getPath("userData"), "window-appearance.txt"));
    }
    desktopMainWindowCloseSettings = createDesktopMainWindowCloseSettingsStore(
      join(app.getPath("userData"), "main-window-close-settings.json"), process.platform
    );
    await desktopMainWindowCloseSettings.initialize();
    const dock = process.platform === "darwin" ? app.dock : undefined;
    const canRestorePresence = () => canShowDesktopWindow({
      quitting,
      channelQuitHandoffPending: desktopUpdateChannelQuitHandoffPending,
      nativeInstallQuitHandoffPending: desktopUpdateNativeInstallQuitHandoffPending,
      completeExitQuitHandoffPending: desktopCompleteExitQuitHandoffPending
    });
    desktopWallpaperStore = new DesktopWallpaperStore({ directory: join(app.getPath("userData"), "wallpaper"), dockAvailable: !!dock });
    await desktopWallpaperStore.initialize();
    if (dock) {
      desktopDockIcon = new DesktopDockIcon(app.isPackaged ? join(process.resourcesPath, "dock-icons")
        : resolve(sourceDirectory, "../../../packages/brand-assets/src"), png => {
        const image = nativeImage.createFromBuffer(png);
        if (image.isEmpty()) throw new Error("Missing Dock icon.");
        dock.setIcon(image);
      });
      desktopWallpaperStore.onChanged(() => refreshDesktopDockIcon());
      nativeTheme.on("updated", () => refreshDesktopDockIcon());
      desktopAppPresence = new DesktopAppPresence({
        kind: "dock", dock, regular: () => app.setActivationPolicy("regular"), restoreIcon: () => refreshDesktopDockIcon(true)
      }, canRestorePresence);
      restoreDesktopAppPresence();
      refreshDesktopDockIcon();
    } else if (process.platform === "win32") {
      desktopAppPresence = new DesktopAppPresence({ kind: "taskbar", main: () => mainWindow }, canRestorePresence);
    }
    desktopWallpaperStore.onChanged(broadcastDesktopWallpaperSettings);
    app.once("will-quit", startWallpaperPlayback(desktopWallpaperStore));
    protocol.handle(DESKTOP_WALLPAPER_SCHEME, createDesktopWallpaperProtocolHandler(desktopWallpaperStore));
    await initializeDesktopNativeTaskStatus();
    await initializeDesktopMenuBar();
    if (shouldRunDesktopUpdateStartup()) desktopUpdateStartupPhase = { kind: "checking" };
    await initializeDesktopKeepAwake();
    initializeNativeGamepad();
    await initializeDedicatedHardwareInput();
    desktopRemoteDesktopSettings = createDesktopRemoteDesktopSettingsStore(
      join(app.getPath("userData"), "remote-desktop-settings.json")
    );
    await desktopRemoteDesktopSettings.initialize();
    const currentWork: DesktopAwayGuardServiceOptions["currentWork"] = () => {
      const owner = managedOrchestratorRuntime;
      if (!owner || !isDesktopDevicePeerAgentAuthorityCurrent(owner.connection)) return undefined;
      return {
        owner,
        read: async signal => {
          const { runningTasks, nextScheduledRunAt } = await readDesktopLocalWork(owner.connection, signal, owner);
          return { runningTasks, ...(nextScheduledRunAt && { nextScheduledRunAt: timestampMs(nextScheduledRunAt) }) };
        }
      };
    };
    const notifyAwayGuard = (state: AwayGuardState) => {
      if (quitting || !mainWindow || !currentMainWindowDocumentOccurrence()) return;
      try { mainWindow.webContents.send(DESKTOP_CHANNELS.awayGuardChanged, state); } catch { /* window retired */ }
    };
    const privacyChanged = (enabled: boolean) => {
      if (enabled) managedDocumentWatch?.notices.hide();
      desktopKeepAwakeController?.setPrivacyScreen(enabled);
    };
    if (process.platform === "darwin" && Number(operatingSystemRelease().split(".")[0]) >= 23) {
      desktopAwayGuard = await createDesktopAwayGuardService({
        settingsPath: join(app.getPath("userData"), "away-guard.json"),
        lockKeyRuntime: {
          register: (key, action) => globalShortcut.register(key, action),
          unregister: key => globalShortcut.unregister(key),
          resolveBinary: resolveDesktopRemoteDesktopInputBinary,
          spawn: binary => spawn(binary, ["--lock-keys"], { stdio: "pipe", windowsHide: true }),
          now: () => performance.now()
        },
        currentWork,
        locale: () => applicationMenuLocale,
        onMenuChanged: () => {
          installDesktopApplicationMenu();
          refreshTrayContextMenu();
        },
        onStateChanged: notifyAwayGuard,
        onExcludedWindows: ids => { if (!ids.length) restoreDesktopAppPresence(); },
        setPrivacyKeepAwake: privacyChanged
      });
      macScreenGuardMenu = desktopAwayGuard.menuItem;
      app.once("will-quit", () => { desktopAwayGuard?.dispose(); });
    } else if (process.platform === "linux") {
      let displayBlocker: number | undefined;
      linuxAwayGuard = await createLinuxAwayGuard({
        settingsPath: join(app.getPath("userData"), "away-guard.json"),
        onStateChanged: notifyAwayGuard,
        privacyChanged, currentWork,
        remoteActive: () => [...capturedDesktopRemoteDesktopHosts].some(host => host.state !== undefined || host.privacyRequested),
        keepDisplayAwake: enabled => {
          if (enabled && displayBlocker === undefined) displayBlocker = powerSaveBlocker.start("prevent-display-sleep");
          if (!enabled && displayBlocker !== undefined) {
            powerSaveBlocker.stop(displayBlocker);
            displayBlocker = undefined;
          }
        }
      });
      app.once("will-quit", () => { linuxAwayGuard?.dispose(); });
    }
    await desktopRemoteDesktopViewerPreferences.initialize();
    registerIpc();
    if (supportsRegionCapture(process.platform, process.env)) {
      initializeRegionCapture();
    }
    installMicrophoneLifecycle();
    installProviderModelPowerLifecycle();
    const stopSleepAware = installSleepAware({
      platform: process.platform,
      isScreenLocked: () => {
        const status = powerMonitor.getSystemIdleState(1);
        return status === "unknown" ? undefined : status === "locked";
      },
      isOnline: () => net.isOnline(),
      onPowerChange: state => desktopInputHandoffHost?.reportSleepState(state),
      subscribe(event, listener) {
        if (event === "suspend") {
          powerMonitor.on("suspend", listener);
          return () => { powerMonitor.removeListener("suspend", listener); };
        }
        if (event === "resume") {
          powerMonitor.on("resume", listener);
          return () => { powerMonitor.removeListener("resume", listener); };
        }
        if (event === "lock-screen") {
          powerMonitor.on("lock-screen", listener);
          return () => { powerMonitor.removeListener("lock-screen", listener); };
        }
        powerMonitor.on("unlock-screen", listener);
        return () => { powerMonitor.removeListener("unlock-screen", listener); };
      },
      now: Date.now,
      getSystemIdleTime: () => powerMonitor.getSystemIdleTime(),
      startSampling(listener, intervalMs) {
        const timer = setInterval(listener, intervalMs);
        timer.unref();
        return () => clearInterval(timer);
      },
      log(message, fields) {
        process.stderr.write(`[sleep-aware] ${message} ${JSON.stringify(fields)}\n`);
      }
    });
    app.once("will-quit", () => { stopSleepAware(); });
    preferredSystemLocale = readDesktopPreferredSystemLocale(app);
    applicationMenuLocale = preferredSystemLocale;
    installDesktopApplicationMenu();
    createWindow();
    recordPackagedSmokeProgress("main_window_created");
    if (externalPackagedE2e && packagedSmokeResultPath !== undefined) {
      writeFileSync(`${packagedSmokeResultPath}.startup.json`, JSON.stringify({
        pid: process.pid, executablePath: process.execPath,
        userDataPath: app.getPath("userData"), packaged: app.isPackaged,
        backgroundColor: mainWindow?.getBackgroundColor()
      }), { flag: "wx", mode: 0o600 });
    }
    initializeDesktopDevicePeerAgentLifecycle();
    void beginDesktopUpdateStartup();
    if (!packagedSmoke) ensureTray();
    if (externalPackagedE2e) recordPackagedSmokeProgress("app_ready_startup_returned");
  }).catch((error: unknown) => {
    const message = safeSmokeError(error);
    recordPackagedSmokeProgress(`app_ready_failed ${message}`);
    process.stderr.write(`JOKO_DESKTOP_APP_READY_FAILED ${message}\n`);
    if (packagedSmoke) {
      finishPackagedSmoke(`JOKO_DESKTOP_APP_READY_FAILED ${message}`, 1);
    } else {
      disposeDesktopUpdateLifecycle();
      app.exit(1);
    }
  });
}

function ordinaryWindowStartupAppearance(): { readonly backgroundColor: string; readonly additionalArguments?: string[] } {
  const theme = desktopWindowAppearance?.theme();
  const additionalArguments = linuxAwayGuard ? ["--joko-linux-away-guard"] : [];
  if (theme === undefined) return { backgroundColor: "#f2f2f2", additionalArguments };
  additionalArguments.push(`--joko-window-theme=${theme}`);
  return { backgroundColor: desktopWindowBackground(theme, nativeTheme.shouldUseDarkColors), additionalArguments };
}

function loadInspectorWindowState(): windowStateKeeper.State {
  return windowStateKeeper({
    defaultWidth: INSPECTOR_WINDOW_DEFAULT_GEOMETRY.width,
    defaultHeight: INSPECTOR_WINDOW_DEFAULT_GEOMETRY.height,
    file: INSPECTOR_WINDOW_STATE_FILE
  });
}

function createWindow(): void {
  desktopRemoteDesktopViewerPrewarm.cancel();
  const retiredDocument = mainWindowDocuments.retireCurrent();
  const retiredContents = mainWindow === undefined ? undefined : mainWindowContentsByWindow.get(mainWindow);
  if (retiredDocument === undefined && retiredContents !== undefined) {
    desktopRemoteDesktopViewers.retireSource(retiredContents);
  }
  if (retiredDocument !== undefined) {
    desktopRemoteDesktopViewers.retireSource(retiredDocument.endpoint);
    desktopNotifications.retireOwner(retiredDocument.endpoint, retiredDocument.occurrence);
    retireDedicatedHardwareCatalogOwner(retiredDocument.endpoint, retiredDocument.occurrence);
  }
  desktopDeepLinkDelivery.resetRenderer();
  desktopTaskSharingInvitations.resetDocument();
  const frameOptions = process.platform === "darwin"
    ? { titleBarStyle: "hidden" as const, trafficLightPosition: { x: 12, y: 16 } }
    : { frame: false };
  const savedMaximized = process.platform === "win32"
    && readPersistedMainWindowMaximization(join(app.getPath("userData"), MAIN_WINDOW_STATE_FILE));
  const mainWindowState = windowStateKeeper({
    defaultWidth: MAIN_WINDOW_DEFAULT_GEOMETRY.width,
    defaultHeight: MAIN_WINDOW_DEFAULT_GEOMETRY.height,
    file: MAIN_WINDOW_STATE_FILE
  });
  managedMainWindowState = mainWindowState;
  const startup = planMainWindowStartup(mainWindowState, {
    platform: process.platform, savedMaximized, defaults: MAIN_WINDOW_DEFAULT_GEOMETRY,
    workArea: bounds => screen.getDisplayMatching(bounds).workArea
  });
  const appearance = ordinaryWindowStartupAppearance();
  if (process.platform === "linux" && desktopRegionCapture) appearance.additionalArguments?.push("--joko-x11-region-capture");
  const window = new BrowserWindow({
    ...startup.bounds,
    backgroundColor: appearance.backgroundColor,
    title: "Joko",
    autoHideMenuBar: true,
    show: false,
    ...activationClickBrowserWindowOptions(),
    ...frameOptions,
    webPreferences: {
      // Sandboxed Electron preload scripts run in a restricted CommonJS
      // environment. TypeScript emits this `.cts` entry as preload.cjs.
      preload: join(sourceDirectory, "preload.cjs"),
      ...(appearance.additionalArguments === undefined ? {} : { additionalArguments: appearance.additionalArguments }),
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      safeDialogs: true,
      spellcheck: false
    }
  });
  const windowContents = onDesktopWindowClosed(window, (contents) => {
    const sourceId = contents.id;
    releaseDesktopAttentionSource(sourceId);
    releaseApplicationMenuShortcutRecording(sourceId);
    clearDesktopNativeTaskStatusVisibility(contents);
    if (mainWindow === window) {
      retireMainWindowDocument(window, contents);
      clearNativeTaskStatusProjection();
      unregisterVoiceAndAwayGuardShortcuts();
      stopGlobalVoiceShortcutCapture(contents);
      resetGlobalVoicePresentation();
      destroyInspectorWindow();
      mainWindow = undefined;
      noteMainWindowRestore = undefined;
    }
  });
  mainWindowContentsByWindow.set(window, windowContents);
  const attentionSourceId = windowContents.id;
  mainWindow = window;
  window.on("show", restoreDesktopAppPresence);
  restoreDesktopAppPresence();
  bindNativeTrackpadForApplicationWindow(window);
  if (process.platform === "win32" || process.platform === "linux") {
    window.on("app-command", (event, command) => {
      if (command !== "browser-backward" && command !== "browser-forward") return;
      event.preventDefault();
      if (quitting || desktopUpdateStartupPhase !== undefined || window !== mainWindow
        || window.isDestroyed() || !window.isFocused() || windowContents.isDestroyed()
        || windowContents.isCrashed() || windowContents.isLoadingMainFrame() || !isTrustedApplicationContents(windowContents)) return;
      const occurrence = mainWindowDocuments.currentFor(windowContents);
      if (occurrence !== undefined) {
        windowContents.send(DESKTOP_CHANNELS.sessionHistoryNavigate, occurrence, command === "browser-backward" ? -1 : 1);
      }
    });
  }
  if (externalPackagedE2e && packagedSmokeResultPath !== undefined) {
    windowContents.once("did-start-loading", () => recordPackagedSmokeProgress("main_window_load_started"));
    windowContents.once("did-navigate", () => recordPackagedSmokeProgress("main_window_navigation_committed"));
    windowContents.once("unresponsive", () => recordPackagedSmokeProgress("main_window_renderer_unresponsive"));
    const pendingPreloadStages = new Map<string, string>([
      [MCP_APP_CAPTURE, "main_window_preload_mcp_app"],
      [DESKTOP_LINKSPAN_CAPTURE, "main_window_preload_linkspan"],
      [DESKTOP_CHANNELS.mainDocumentOccurrenceGet, "main_window_preload_document"],
      [DESKTOP_CHANNELS.openWithCaptureDocument, "main_window_preload_open_with"],
      [DESKTOP_CHANNELS.nativeGamepadCaptureDocument, "main_window_preload_gamepad"],
      [DESKTOP_CHANNELS.nativeTaskStatusGetAvailability, "main_window_preload_task_status"],
      [DESKTOP_CHANNELS.preferredSystemLocaleGet, "main_window_preload_locale"]
    ]);
    const observePreload = (_event: unknown, channel: string): void => {
      const stage = pendingPreloadStages.get(channel);
      if (stage === undefined) return;
      pendingPreloadStages.delete(channel);
      recordPackagedSmokeProgress(stage);
    };
    windowContents.on("ipc-message-sync", observePreload);
    windowContents.once("dom-ready", () => windowContents.off("ipc-message-sync", observePreload));
    windowContents.once("dom-ready", () => recordPackagedSmokeProgress("main_window_dom_ready"));
    windowContents.once("preload-error", () => recordPackagedSmokeProgress("main_window_preload_failed"));
    windowContents.once("did-finish-load", () => recordPackagedSmokeProgress("main_window_load_finished"));
    windowContents.once("did-fail-load", () => recordPackagedSmokeProgress("main_window_load_failed"));
    windowContents.once("render-process-gone", (_event, details) => {
      recordPackagedSmokeProgress(`main_window_renderer_gone ${details.reason}`);
    });
    window.once("ready-to-show", () => recordPackagedSmokeProgress("main_window_ready_to_show"));
    window.once("show", () => recordPackagedSmokeProgress("main_window_shown"));
    window.once("closed", () => recordPackagedSmokeProgress("main_window_closed"));
  }
  let mainUiLoadRecovery: Promise<void> | undefined;
  const beginMainUiLoadRecovery = (initialFailure?: unknown): void => {
    if (mainUiLoadRecovery !== undefined || window.isDestroyed() || quitting) return;
    const options = {
      unavailable: () => window.isDestroyed() || quitting,
      load: () => loadUi(window),
      presentFailure: (error: unknown, attempt: number) =>
        presentDesktopWindowLoadFailure("main", error, attempt),
      close: () => {
        if (!window.isDestroyed()) window.destroy();
        if (!quitting) app.quit();
      }
    };
    const recovery = initialFailure === undefined
      ? loadDesktopWindowWithRecovery(options)
      : recoverDesktopWindowAfterFailure(options, initialFailure);
    const operation = recovery
      .then(() => undefined)
      .catch((error: unknown) => {
        process.stderr.write(`JOKO_DESKTOP_WINDOW_RECOVERY_FAILED ${safeSmokeError(error)}\n`);
      })
      .finally(() => {
        if (mainUiLoadRecovery === operation) mainUiLoadRecovery = undefined;
      });
    mainUiLoadRecovery = operation;
  };
  installDesktopNativeTaskStatusVisibilityLifecycle(window);
  window.on("show", () => refreshDedicatedHardwarePrimaryVisibility(window, true));
  window.on("restore", () => refreshDedicatedHardwarePrimaryVisibility(window, true));
  window.on("hide", () => refreshDedicatedHardwarePrimaryVisibility(window));
  window.on("minimize", () => refreshDedicatedHardwarePrimaryVisibility(window));
  if (process.platform === "darwin") installMacMainWindowWidthRecovery(window, bounds => screen.getDisplayMatching(bounds).workArea);
  const geometry = new MainInspectorGeometry(window, bounds => screen.getDisplayMatching(bounds).workArea);
  inspectorGeometry.set(window, geometry);
  startup.manage(geometry.persistenceView);
  if (process.platform === "win32") noteMainWindowRestore = installWindowsMainWindowMaximizeRecovery(window, screen);
  window.webContents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
    if (isDesktopMainDocumentReplacementNavigation(isMainFrame, isInPlace)) {
      // An attempted navigation is not proof that a replacement Document
      // committed: beforeunload or load failure may leave this preload alive.
      // Inspector intentionally retires on every non-in-place main-frame
      // attempt; main-Document authority rotates only when the next preload
      // synchronously captures its occurrence.
      for (const entry of [...inspectorWindows.values()]) entry.lifecycle.ownerRetired(window);
      retireNativeTaskStatusProjection();
    }
  });
  window.webContents.on("did-start-loading", () => {
    unregisterVoiceAndAwayGuardShortcuts();
    stopGlobalVoiceShortcutCapture(window.webContents);
    resetGlobalVoicePresentation();
    resetMainApplicationMenuState(window.webContents);
    desktopMenuBar?.clear();
  });
  windowContents.on("did-stop-loading", () => {
    if (mainWindow === window && !windowContents.isDestroyed()) requestNativeTaskStatusProjection(false);
  });
  if (externalPackagedE2e && packagedSmokeResultPath !== undefined) {
    windowContents.once("did-start-loading", () => recordPackagedSmokeProgress("main_window_load_start_handlers_returned"));
  }
  window.webContents.on("render-process-gone", (_event, details) => {
    recordPackagedSmokeNativeCleanup("main_render_process_gone_entered");
    retireMainWindowDocument(window, window.webContents, true);
    recordPackagedSmokeNativeCleanup("main_render_process_gone_document_retired");
    recordPackagedSmokeNativeCleanup("main_render_process_gone_inspector_retirement_started");
    for (const entry of [...inspectorWindows.values()]) entry.lifecycle.ownerRetired(window);
    recordPackagedSmokeNativeCleanup("main_render_process_gone_inspector_retirement_completed");
    recordPackagedSmokeNativeCleanup("main_render_process_gone_voice_shortcut_unregister_started");
    unregisterVoiceAndAwayGuardShortcuts();
    recordPackagedSmokeNativeCleanup("main_render_process_gone_voice_shortcut_unregister_completed");
    recordPackagedSmokeNativeCleanup("main_render_process_gone_voice_capture_stop_started");
    stopGlobalVoiceShortcutCapture(window.webContents);
    recordPackagedSmokeNativeCleanup("main_render_process_gone_voice_capture_stop_completed");
    recordPackagedSmokeNativeCleanup("main_render_process_gone_voice_presentation_reset_started");
    resetGlobalVoicePresentation();
    recordPackagedSmokeNativeCleanup("main_render_process_gone_voice_presentation_reset_completed");
    recordPackagedSmokeNativeCleanup("main_render_process_gone_menu_reset_started");
    resetMainApplicationMenuState(window.webContents);
    recordPackagedSmokeNativeCleanup("main_render_process_gone_menu_reset_completed");
    recordPackagedSmokeNativeCleanup("main_render_process_gone_task_status_clear_started");
    clearNativeTaskStatusProjection();
    recordPackagedSmokeNativeCleanup("main_render_process_gone_task_status_clear_completed");
    recordPackagedSmokeNativeCleanup("main_render_process_gone_task_visibility_clear_started");
    clearDesktopNativeTaskStatusVisibility(window.webContents);
    recordPackagedSmokeNativeCleanup("main_render_process_gone_task_visibility_clear_completed");
    recordPackagedSmokeNativeCleanup("main_render_process_gone_attention_release_started");
    releaseDesktopAttentionSource(attentionSourceId);
    recordPackagedSmokeNativeCleanup("main_render_process_gone_attention_release_completed");
    if (!packagedSmoke && !window.isDestroyed() && !quitting) {
      beginMainUiLoadRecovery(desktopRendererLossError("main", details));
    }
    recordPackagedSmokeNativeCleanup("main_render_process_gone_returned");
  });
  window.webContents.on("will-prevent-unload", notifyDesktopQuitBlocked);
  installSelectionContextMenu(window, {
    platform: process.platform,
    systemLocale: () => applicationMenuLocale,
    buildMenu: (template) => Menu.buildFromTemplate([...template]),
    openExternal: openExternalSafely
  });
  const electronSession = window.webContents.session;
  electronSession.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) =>
    isAllowedDesktopMicrophoneRequest({
      permission,
      trustedOwner: webContents !== null && isTrustedApplicationContents(webContents),
      mainFrame: microphoneMainFrameFromPermissionDetails(details),
      trustedFrameUrl: webContents?.getURL() ?? "",
      requestingUrl: requestingUrlFromPermissionDetails(details, requestingOrigin),
      mediaTypes: microphoneMediaTypesFromPermissionDetails(details)
    }) || isAllowedDesktopClipboardWriteRequest({
      permission,
      trustedOwner: webContents !== null && isTrustedClipboardWriteContents(webContents),
      mainFrame: microphoneMainFrameFromPermissionDetails(details),
      trustedFrameUrl: webContents?.getURL() ?? "",
      requestingUrl: requestingUrlFromPermissionDetails(details, requestingOrigin)
    }));
  electronSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    callback(isAllowedDesktopMicrophoneRequest({
      permission,
      trustedOwner: isTrustedApplicationContents(webContents),
      mainFrame: microphoneMainFrameFromPermissionDetails(details),
      trustedFrameUrl: webContents.getURL(),
      requestingUrl: requestingUrlFromPermissionDetails(details),
      mediaTypes: microphoneMediaTypesFromPermissionDetails(details)
    }) || isAllowedDesktopClipboardWriteRequest({
      permission,
      trustedOwner: isTrustedClipboardWriteContents(webContents),
      mainFrame: microphoneMainFrameFromPermissionDetails(details),
      trustedFrameUrl: webContents.getURL(),
      requestingUrl: requestingUrlFromPermissionDetails(details)
    }));
  });
  electronSession.setDevicePermissionHandler(() => false);
  window.webContents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  if (!downloadBlockedSessions.has(electronSession)) {
    downloadBlockedSessions.add(electronSession);
    electronSession.on("will-download", (event) => event.preventDefault());
  }
  window.webContents.on("will-attach-webview", (event) => event.preventDefault());
  window.webContents.on("select-bluetooth-device", (event, _devices, callback) => {
    event.preventDefault();
    callback("");
  });
  window.webContents.setWindowOpenHandler(({ url, frameName, features, postBody, referrer }) => {
    if (referrer.url !== "" && !isAllowedPrimaryWindowNavigation(referrer.url, navigationPolicy)) {
      return { action: "deny" };
    }
    if (isInspectorWindowOpenRequest(url, frameName) &&
      features === INSPECTOR_WINDOW_FEATURES && postBody === undefined) {
      if (inspectorWindows.size >= 8 || [...inspectorWindows.values()].some(entry => entry.frameName === frameName)) {
        return { action: "deny" };
      }
      const inspectorWindowState = loadInspectorWindowState();
      const inspectorFrameOptions = process.platform === "darwin"
        ? { titleBarStyle: "hidden" as const, trafficLightPosition: { x: 12, y: 16 } }
        : { frame: false };
      return {
        action: "allow",
        outlivesOpener: false,
        overrideBrowserWindowOptions: {
          x: inspectorWindowState.x,
          y: inspectorWindowState.y,
          width: inspectorWindowState.width,
          height: inspectorWindowState.height,
          minWidth: 360,
          minHeight: 480,
          title: "Joko Inspector",
          autoHideMenuBar: true,
          show: false,
          backgroundColor: "#f2f2f2",
          ...activationClickBrowserWindowOptions(),
          ...inspectorFrameOptions,
          webPreferences: {
            preload: join(sourceDirectory, "inspector-preload.cjs"),
            contextIsolation: true,
            devTools: !app.isPackaged,
            nodeIntegration: false,
            nodeIntegrationInSubFrames: false,
            nodeIntegrationInWorker: false,
            sandbox: true,
            webSecurity: true,
            allowRunningInsecureContent: false,
            webviewTag: false,
            navigateOnDragDrop: false,
            safeDialogs: true,
            spellcheck: false
          }
        }
      };
    }
    if (isSafeExternalUrl(url)) void openExternalSafely(url).catch(() => undefined);
    return { action: "deny" };
  });
  window.webContents.on("did-create-window", (childWindow, details) => {
    const opener = childWindow.webContents.opener;
    if (opener !== window.webContents.mainFrame || !isAllowedPrimaryWindowNavigation(opener.url, navigationPolicy) ||
      !isInspectorWindowOpenRequest(details.url, details.frameName) || inspectorWindows.size >= 8 ||
      [...inspectorWindows.values()].some(entry => entry.frameName === details.frameName)) {
      childWindow.destroy();
      return;
    }
    installInspectorWindowSecurity(childWindow, window, details.frameName);
  });
  window.webContents.on("will-navigate", (event, url) => {
    if (!isAllowedPrimaryWindowNavigation(url, navigationPolicy)) {
      event.preventDefault();
      if (isSafeExternalUrl(url)) void openExternalSafely(url).catch(() => undefined);
    }
  });
  window.webContents.on("will-redirect", (event, url) => {
    if (!isAllowedPrimaryWindowNavigation(url, navigationPolicy)) event.preventDefault();
  });
  electronSession.webRequest.onBeforeRequest((details, callback) => {
    observePackagedSmokeRequest(details, "start");
    let protocol: string | undefined;
    try { protocol = new URL(details.url).protocol; } catch { protocol = undefined; }
    if (protocol === `${MCP_APP_SCHEME}:`) { callback({ cancel: !desktopMcpApps.allowRequest(details) }); return; }
    if (protocol === `${DESKTOP_WALLPAPER_SCHEME}:`) {
      const contents = details.webContents ?? BrowserWindow.getAllWindows()
        .find(candidate => !candidate.isDestroyed() && candidate.webContents.id === details.webContentsId)?.webContents;
      const expected = details.url.startsWith("joko-wallpaper://video/") ? "media" : "image";
      callback({ cancel: details.resourceType !== expected || contents === undefined || contents.isDestroyed()
        || details.frame !== contents.mainFrame || !isTrustedApplicationContents(contents) });
      return;
    }
    if (
      (protocol === "file:" || protocol === `${DESKTOP_APP_SCHEME}:`) &&
      !isAllowedPackagedBundleResource(details.url, navigationPolicy)
    ) {
      callback({ cancel: true });
      return;
    }
    if (
      (protocol === "http:" || protocol === "https:" || protocol === "ws:" || protocol === "wss:") &&
      !isAllowedRendererNetworkUrl(details.url)
    ) {
      callback({ cancel: true });
      return;
    }
    callback({});
  });
  electronSession.webRequest.onHeadersReceived((details, callback) => {
    observePackagedSmokeRequest(details, "headers");
    if (details.url.startsWith(`${MCP_APP_SCHEME}:`) || desktopMcpApps.isAppFrame(details.frame ?? undefined)
      || !shouldMergeDesktopFrameContentSecurityPolicy(details.resourceType, details.url, navigationPolicy.developmentOrigin ?? DESKTOP_APP_ORIGIN)) {
      callback({ responseHeaders: details.responseHeaders });
      return;
    }
    callback({
      responseHeaders: mergeContentSecurityPolicyHeaders(details.responseHeaders)
    });
  });
  if (packagedSmoke) {
    electronSession.webRequest.onCompleted(details => observePackagedSmokeRequest(details, "completed"));
    electronSession.webRequest.onErrorOccurred(details => observePackagedSmokeRequest(details, "failed"));
  }
  const closeController = createDesktopMainWindowCloseController({
    isCurrent: () => mainWindow === window && !window.isDestroyed() && canApplyMainWindowClose(),
    read: () => requireDesktopMainWindowCloseSettings().initialize(),
    currentSettings: () => requireDesktopMainWindowCloseSettings().get(),
    prompt: async (signal) => {
      const labels = desktopMainWindowCloseLabels(applicationMenuLocale);
      const keepRunning = process.platform === "win32" ? "tray" : "minimize";
      const result = await dialog.showMessageBox(window, {
        type: "question", title: labels.title, message: labels.message, detail: labels.detail,
        buttons: [labels.cancel, labels[keepRunning], labels.quit], defaultId: 0, cancelId: 0, noLink: true, signal
      });
      return result.response === 1 ? keepRunning : result.response === 2 ? "quit" : null;
    },
    save: async (behavior, expectedRevision, isCurrent) => {
      const settings = await requireDesktopMainWindowCloseSettings().set({ behavior, expectedRevision }, isCurrent);
      broadcastDesktopMainWindowCloseSettings(settings);
      return settings;
    },
    apply: (behavior, isCurrent) => applyDesktopMainWindowCloseBehavior(window, behavior, {
      isCurrent, quit: () => app.quit(), hideToTray: (current) => closeWindowToTray(window, current)
    }),
    onError: async (signal) => {
      const labels = desktopMainWindowCloseLabels(applicationMenuLocale);
      await dialog.showMessageBox(window, {
        type: "error", title: labels.title, message: labels.failure, buttons: [labels.cancel], cancelId: 0, signal
      });
    }
  });
  mainWindowCloseController = closeController;
  window.once("closed", () => {
    closeController.cancelPending();
    if (mainWindowCloseController === closeController) mainWindowCloseController = undefined;
  });
  window.on("close", (event) => {
    // Electron's macOS autoUpdater emits before-quit only after it has started
    // closing windows. The post-stop native handoff flag is therefore also an
    // authoritative close boundary; dirty beforeunload may still cancel it,
    // in which case the driver's will-quit timeout recovers managed Orchestrator.
    if (quitting || desktopUpdateNativeInstallQuitHandoffPending) return;
    event.preventDefault();
    // All main-window close entrances share the device preference. macOS
    // retains its existing keep-running behavior without a platform override.
    if (process.platform === "darwin") void closeWindowToTray(window,
      () => mainWindow === window && !window.isDestroyed() && canApplyMainWindowClose());
    else void closeController.request();
  });
  window.on("hide", () => { for (const entry of inspectorWindows.values()) entry.lifecycle.ownerHidden(window); });
  window.on("minimize", () => { for (const entry of inspectorWindows.values()) entry.lifecycle.ownerHidden(window); });
  window.on("show", () => { for (const entry of inspectorWindows.values()) entry.lifecycle.ownerShown(window); });
  window.on("restore", () => { for (const entry of inspectorWindows.values()) entry.lifecycle.ownerShown(window); });
  if (packagedSmoke) {
    const timeout = setTimeout(() => {
      process.stderr.write("JOKO_DESKTOP_SMOKE_TIMEOUT\n");
      finishPackagedSmoke("JOKO_DESKTOP_SMOKE_TIMEOUT", 1);
    }, packagedSmokeTimeoutMs);
    timeout.unref();
    const failInitialPackagedSmokeLoad = (_event: unknown, code: number, description: string): void => {
      clearTimeout(timeout);
      process.stderr.write(`JOKO_DESKTOP_SMOKE_LOAD_FAILED ${code} ${description.slice(0, 500)}\n`);
      finishPackagedSmoke(`JOKO_DESKTOP_SMOKE_LOAD_FAILED ${code} ${description.slice(0, 500)}`, 1);
    };
    window.webContents.once("did-fail-load", failInitialPackagedSmokeLoad);
    window.webContents.once("did-finish-load", () => {
      // This listener owns only the initial bundle load. Later full-journey
      // probes deliberately fail a main-Document request and must observe that
      // failure without a stale startup listener terminating the smoke.
      window.webContents.removeListener("did-fail-load", failInitialPackagedSmokeLoad);
      void window.webContents.executeJavaScript(
        [
          "(async () => {",
          "  const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));",
          "  let genericConnectionScreenSeen = Boolean(document.querySelector('.connection-screen'));",
          "  const observer = new MutationObserver(() => {",
          "    if (document.querySelector('.connection-screen')) genericConnectionScreenSeen = true;",
          "  });",
          "  observer.observe(document.documentElement, { childList: true, subtree: true });",
          "  try {",
          "    const shellMountDeadline = Date.now() + 15_000;",
          "    while (!(document.getElementById('root')?.childElementCount > 0) && Date.now() < shellMountDeadline) await sleep(100);",
          "    const shellReady = Boolean(",
          "      document.getElementById('root')?.childElementCount > 0 &&",
          "      window.jokoDesktop &&",
          "      typeof window.jokoDesktop.platform === 'string' &&",
          "      typeof window.jokoDesktop.chooseFiles === 'function' &&",
          "      typeof window.jokoDesktop.dedicatedHardware?.getDedicatedHardwareState === 'function' &&",
          "      typeof window.jokoDesktop.extensionLibraries?.pickLocation === 'function' &&",
          "      typeof window.jokoDesktop.extensionLibraries?.reveal === 'function' &&",
          "      typeof window.jokoDesktop.extensionLibraries?.beginSave === 'function' &&",
          "      typeof window.jokoDesktop.extensionLibraries?.commitSave === 'function' &&",
          "      typeof window.jokoDesktop.extensionLibraries?.cancelSave === 'function' &&",
          "      typeof window.jokoDesktop.extensionLibraries?.clipboardWrite === 'function' &&",
          "      typeof window.jokoDesktop.deepLinks?.takePending === 'function' &&",
          "      typeof window.jokoDesktop.deepLinks?.acknowledge === 'function' &&",
          "      typeof window.jokoDesktop.deepLinks?.onNavigate === 'function' &&",
          "      typeof window.jokoDesktop.discovery?.scan === 'function' &&",
          "      typeof window.jokoDesktop.managedOrchestrator?.getConnection === 'function' &&",
          "      typeof window.jokoDesktop.managedOrchestrator?.getStatus === 'function' &&",
          "      typeof window.jokoDesktop.managedOrchestrator?.retry === 'function' &&",
          "      typeof window.jokoDesktop.managedOrchestrator?.adoptConnection === 'function' &&",
          "      typeof window.jokoDesktop.openExternal === 'function' &&",
          "      typeof window.jokoDesktop.updates?.getStatus === 'function' &&",
          "      typeof window.jokoDesktop.updates?.check === 'function' &&",
          "      typeof window.jokoDesktop.updates?.relaunch === 'function' &&",
          "      typeof window.jokoDesktop.updates?.onStatus === 'function' &&",
          "      typeof window.jokoDesktop.window?.minimize === 'function' &&",
          "      typeof window.jokoDesktop.window?.close === 'function' &&",
          "      typeof window.jokoDesktop.sessionWindows?.open === 'function' &&",
          "      typeof window.jokoDesktop.sessionWindows?.beginDragPreview === 'function' &&",
          "      typeof window.jokoDesktop.sessionWindows?.endDragPreview === 'function' &&",
          "      typeof window.jokoDesktop.sessionWindows?.openIfDroppedOutside === 'function' &&",
          "      typeof window.jokoDesktop.runtimeProcessMonitor?.open === 'function' &&",
          "      typeof window.jokoDesktop.credentials?.get === 'function'",
          "    );",
          `    const connectOrigin = ${JSON.stringify(packagedSmokeConnectOrigin ?? "")};`,
          `    const publicHttpOrigin = ${JSON.stringify(packagedSmokePublicHttpOrigin ?? "")};`,
          "    if (!shellReady || location.origin !== 'joko://app' || !globalThis.crypto?.subtle || connectOrigin === '' || publicHttpOrigin === '') {",
          "      throw new Error('Desktop shell or secure renderer primitives are unavailable: ' + JSON.stringify({",
          "        rootMounted: document.getElementById('root')?.childElementCount > 0,",
          "        bridge: Boolean(window.jokoDesktop), platform: typeof window.jokoDesktop?.platform === 'string', shellReady,",
          "        origin: location.origin === 'joko://app', crypto: Boolean(globalThis.crypto?.subtle),",
          "        connectConfigured: connectOrigin !== '', publicHttpConfigured: publicHttpOrigin !== ''",
          "      }));",
          "    }",
          "    const loginDeadline = Date.now() + 15_000;",
          "    while (!genericConnectionScreenSeen && Date.now() < loginDeadline) await sleep(100);",
          "    if (!genericConnectionScreenSeen || !document.querySelector('.connection-screen')) {",
          "      throw new Error('The generic connection screen did not appear before managed connection.');",
          "    }",
          `    const managedDeadline = Date.now() + ${packagedSmokeManagedReadyTimeoutMs};`,
          "    let managedStatus;",
          "    let managedConnection;",
          "    let managedConnectClicked = false;",
          "    do {",
          "      [managedStatus, managedConnection] = await Promise.all([",
          "        window.jokoDesktop.managedOrchestrator.getStatus(),",
          "        window.jokoDesktop.managedOrchestrator.getConnection()",
          "      ]);",
          "      const managedConnect = document.querySelector('button[data-managed-local-connect]');",
          "      if (",
          "        managedStatus?.state === 'ready' &&",
          "        managedConnection &&",
          "        managedStatus.connection?.profileId === managedConnection.profileId &&",
          "        managedConnect instanceof HTMLButtonElement &&",
          "        !managedConnect.disabled",
          "      ) {",
          "        managedConnect.click();",
          "        managedConnectClicked = true;",
          "        break;",
          "      }",
          "      await sleep(100);",
          "    } while (Date.now() < managedDeadline);",
          "    if (managedStatus?.state !== 'ready' || !managedConnection || !managedConnectClicked) {",
          "      throw new Error(`Managed Orchestrator did not expose the local connection action (state=${String(managedStatus?.state ?? 'unknown')}).`);",
          "    }",
          "    const productDeadline = Date.now() + 15_000;",
          "    while (!document.querySelector('.app') && Date.now() < productDeadline) await sleep(100);",
          "    if (!document.querySelector('.app') || document.querySelector('.connection-screen')) {",
          "      throw new Error('The local connection action did not reach the product UI.');",
          "    }",
          "    const response = await fetch(`${connectOrigin}/joko.v1.ConnectionService/GetServerInfo`, {",
          "      method: 'POST',",
          "      mode: 'cors',",
          "      credentials: 'omit',",
          "      cache: 'no-store',",
          "      referrerPolicy: 'no-referrer',",
          "      headers: {",
          "        'content-type': 'application/json',",
          "        'connect-protocol-version': '1',",
          "        'x-joko-client-version': 'desktop-smoke'",
          "      },",
          "      body: '{}'",
          "    });",
          "    if (!response.ok) throw new Error('Loopback CORS request failed.');",
          "    const body = await response.json();",
          "    if (body?.serverId !== 'desktop-smoke') throw new Error('Loopback CORS response identity was invalid.');",
          "    try {",
          "      await fetch(`${publicHttpOrigin}/public-http-must-be-blocked`, {",
          "        mode: 'cors',",
          "        credentials: 'omit',",
          "        headers: { 'x-joko-client-version': 'desktop-smoke' }",
          "      });",
          "      throw new Error('Public HTTP escaped the renderer network policy.');",
          "    } catch (error) {",
          "      if (error instanceof Error && error.message === 'Public HTTP escaped the renderer network policy.') throw error;",
          "    }",
          "    if (!genericConnectionScreenSeen) throw new Error('The generic connection screen was never observed.');",
          "    return true;",
          "  } finally {",
          "    observer.disconnect();",
          "  }",
          "})()"
        ].join("\n"),
        true
      ).then(async (rendered: unknown) => {
        if (rendered !== true) {
          throw new Error("The packaged product renderer did not return its exact ready marker.");
        }
        await verifyPackagedSmokeDedicatedHardwareState(window);
        if (packagedSmokeScope === "draft") {
          await verifyPackagedSmokeNewTaskDraftCrash(window);
        } else {
          if (nativeTaskStatusSupported) await verifyPackagedSmokeNativeTaskStatus(window);
          if (packagedSmokeScope === "full") {
            if (process.platform === "win32") await verifyPackagedSmokeCredentialReads();
            await verifyPackagedSmokeRuntimeProcessMonitor(window);
            if (process.platform === "win32" || process.platform === "darwin") await verifyPackagedSmokeFullscreen(window);
            await verifyPackagedSmokeSessionWindow(window);
            await verifyPackagedSmokeNewTaskDraftCrash(window);
          } else {
            recordPackagedSmokeProgress("inspector_scope_selected");
          }
          await verifyPackagedSmokeInspectorWindow(window);
        }
      }).then(() => {
        clearTimeout(timeout);
        process.stdout.write("JOKO_DESKTOP_SMOKE_OK\n");
        finishPackagedSmoke("JOKO_DESKTOP_SMOKE_OK", 0);
      }, (error: unknown) => {
        clearTimeout(timeout);
        process.stderr.write(`JOKO_DESKTOP_SMOKE_SCRIPT_FAILED ${safeSmokeError(error)}\n`);
        finishPackagedSmoke(`JOKO_DESKTOP_SMOKE_SCRIPT_FAILED ${safeSmokeError(error)}`, 1);
      });
    });
  } else {
    let initialPresentationHandled = false;
    let alreadyShown = false;
    window.once("show", () => { alreadyShown = true; });
    const canPresent = () => mainWindow === window && !window.isDestroyed() && canShowDesktopWindow({
      quitting,
      channelQuitHandoffPending: desktopUpdateChannelQuitHandoffPending,
      nativeInstallQuitHandoffPending: desktopUpdateNativeInstallQuitHandoffPending,
      completeExitQuitHandoffPending: desktopCompleteExitQuitHandoffPending
    });
    const schedulePrewarm = (): void => {
      if (initialPresentationHandled) return;
      initialPresentationHandled = true;
      desktopRemoteDesktopViewerPrewarm.schedule(window);
    };
    if (startupUpdatePresentation === "pending") {
      startupUpdatePresentation = undefined;
      const recovery = createUpdateRelaunchPresentation({
        readScreen: () => { try { return powerMonitor.getSystemIdleState(1); } catch { return "unknown"; } },
        current: canPresent,
        focused: () => window.isFocused(),
        present: () => {
          showWindowFromTray(window);
          promoteExternalWindowActivation(process.platform, app, window);
          schedulePrewarm();
        },
        settled: () => {
          removeRecoveryListeners();
          schedulePrewarm();
          void deletePrivateFile(updatePresentationPath()).catch(() => undefined);
        }
      });
      const closeRecovery = () => { recovery.dispose(); removeRecoveryListeners(); };
      const removeRecoveryListeners = () => {
        if (updatePresentationAllowsShow === recovery.canPresent) updatePresentationAllowsShow = undefined;
        powerMonitor.removeListener("lock-screen", recovery.locked);
        powerMonitor.removeListener("unlock-screen", recovery.unlocked);
        window.removeListener("focus", recovery.focused);
        window.removeListener("closed", closeRecovery);
      };
      updatePresentationAllowsShow = recovery.canPresent;
      powerMonitor.on("lock-screen", recovery.locked);
      powerMonitor.on("unlock-screen", recovery.unlocked);
      window.on("focus", recovery.focused);
      window.once("closed", closeRecovery);
      window.once("ready-to-show", recovery.ready);
    } else {
      const presentInitialWindow = (): void => {
        if (initialPresentationHandled || !canPresent()) return;
        if (!alreadyShown && !window.isMinimized()) window.show();
        schedulePrewarm();
      };
      window.once("ready-to-show", presentInitialWindow);
      if (process.platform === "linux") {
        // A hidden Linux window can finish loading without emitting ready-to-show.
        windowContents.once("did-finish-load", presentInitialWindow);
      }
    }
  }
  if (packagedSmoke) {
    void loadUi(window).catch((error: unknown) => {
      process.stderr.write(`JOKO_DESKTOP_SMOKE_BUNDLE_FAILED ${safeSmokeError(error)}\n`);
      finishPackagedSmoke(`JOKO_DESKTOP_SMOKE_BUNDLE_FAILED ${safeSmokeError(error)}`, 1);
    });
  } else {
    beginMainUiLoadRecovery();
  }
}

async function verifyPackagedSmokeCredentialReads(): Promise<void> {
  if (!secureStorageAvailable()) throw new Error("Windows secure storage is unavailable.");
  const profileId = `smoke-${randomUUID()}`;
  const readings: { calls: number; synchronousMs: number }[] = [];
  const readsPerRevision = 16;
  try {
    for (let revision = 0; revision < 2; revision++) {
      const secret = randomUUID();
      await storeCredential(profileId, secret);
      const timing = { calls: 0, synchronousMs: 0 };
      for (let i = 0; i < readsPerRevision; i++) {
        if (await readCredential(profileId, timing) !== secret) {
          throw new Error("The current Windows credential was not returned.");
        }
      }
      if (timing.calls !== 1) throw new Error("Windows must decrypt once per credential revision.");
      readings.push(timing);
    }
  } finally {
    await deleteCredential(profileId);
  }
  if (await readCredential(profileId) !== undefined) throw new Error("The deleted Windows credential remained readable.");
  process.stdout.write(`JOKO_DESKTOP_CREDENTIAL_READS ${JSON.stringify({ readsPerRevision, readings })}\n`);
  recordPackagedSmokeProgress("windows_credential_reads_verified");
}

async function verifyPackagedSmokeDedicatedHardwareState(window: BrowserWindow): Promise<void> {
  if (window.isDestroyed() || window.webContents.isDestroyed()) {
    throw new Error("Packaged smoke owner retired before dedicated hardware verification.");
  }
  const raw: unknown = await window.webContents.executeJavaScript([
    "(async () => {",
    "  const readiness = { appPresent: Boolean(document.querySelector('.app')),",
    "    bridgePresent: typeof window.jokoDesktop === 'object',",
    "    dedicatedApiPresent: typeof window.jokoDesktop?.dedicatedHardware?.getDedicatedHardwareState === 'function',",
    "    connectionScreenPresent: Boolean(document.querySelector('.connection-screen')), aboutRequested: location.hash.includes('about') };",
    "  if (!readiness.appPresent || !readiness.dedicatedApiPresent) {",
    "    throw new Error('Dedicated hardware state is unavailable in the product renderer: ' + JSON.stringify(readiness));",
    "  }",
    "  return window.jokoDesktop.dedicatedHardware.getDedicatedHardwareState();",
    "})()"
  ].join("\n"), true);
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Packaged smoke dedicated hardware Snapshot was invalid.");
  }
  const snapshot = raw as Record<string, unknown>;
  if (snapshot.models === null || typeof snapshot.models !== "object" || Array.isArray(snapshot.models)) {
    throw new Error("Packaged smoke dedicated hardware models were invalid.");
  }
  const models = snapshot.models as Record<string, unknown>;
  const expectedModels = {} as Record<DedicatedHardwareModelId, unknown>;
  for (const model of DEDICATED_HARDWARE_MODEL_IDS) {
    const state = models[model];
    if (state === null || typeof state !== "object" || Array.isArray(state)) {
      throw new Error("Packaged smoke dedicated hardware model state was unavailable.");
    }
    const { settingsError: _settingsError, settings: _settings, taskSlots: _taskSlots, ...connection } =
      state as Record<string, unknown>;
    const parsed = parseDedicatedHardwareUtilityMessage({ version: 1, generation: 1, kind: "state", ...connection });
    if (parsed?.kind !== "state" || parsed.model !== model) {
      throw new Error("Packaged smoke dedicated hardware connection state was invalid.");
    }
    expectedModels[model] = {
      model,
      status: "disabled",
      reason: null,
      devicePresent: null,
      transport: null,
      firmwareVersion: null,
      batteryPercent: null,
      charging: null,
      inputPermission: "unknown",
      keymap: parsed.keymap,
      settingsError: null,
      settings: createDefaultDedicatedHardwareSettings(model),
      taskSlots: Array.from({ length: 6 }, (_, slot) => ({ slot, sessionId: null, title: null }))
    };
  }
  if (!isDeepStrictEqual(raw, { version: 1, models: expectedModels })) {
    throw new Error("Packaged smoke dedicated hardware Snapshot did not match the isolated disabled defaults.");
  }
  recordPackagedSmokeProgress("dedicated_hardware_main_snapshot_verified");
}

async function verifyPackagedSmokeNativeTaskStatus(owner: BrowserWindow): Promise<void> {
  if (owner.isDestroyed() || owner.webContents.isDestroyed()) {
    throw new Error("Packaged smoke owner retired before native Task Status verification.");
  }
  const ready = await owner.webContents.executeJavaScript(`(async () => {
    const bridge = window.jokoDesktop?.nativeTaskStatus;
    if (!window.jokoDesktop?.capabilities.includes("native.taskStatus") || !bridge) return false;
    const settings = await bridge.getSettings();
    await bridge.setSettings({ ...settings, enabled: true });
    await bridge.publish({ ownerId: "desktop-smoke-task-status", revision: "1", locale: "en", sessions: [] });
    return true;
  })()`, true) as unknown;
  if (ready !== true) throw new Error("Native Task Status bridge was unavailable in the product renderer.");
  const deadline = Date.now() + 5_000;
  let ambient: BrowserWindow | undefined;
  let compactHeight = 0;
  let idleShape: { idle: boolean; compact: boolean; expanded: boolean; toggle: boolean; ready: string } | undefined;
  let settled = false;
  while (Date.now() < deadline) {
    ambient ??= BrowserWindow.getAllWindows().find(candidate => candidate.getTitle() === "Joko task status");
    if (ambient && (ambient.isDestroyed() || ambient.webContents.isDestroyed())) break;
    if (ambient?.isVisible()) {
      // Enabling the host and publishing the smoke snapshot can start separate
      // loads on the same window. Visibility alone may belong to the first one.
      const contents = ambient.webContents;
      const lifecycle = packagedSmokeNativeTaskStatusLifecycle.get(ambient);
      const load = lifecycle?.findLast(entry => entry.event === "load-started");
      const loaded = lifecycle?.findLast(entry => entry.event === "load-completed" && entry.current);
      const url = contents.getURL();
      if (load && loaded?.load === load.load && !contents.isLoadingMainFrame()
        && url.startsWith(`${NATIVE_TASK_STATUS_DOCUMENT_SCHEME}://panel/`)) {
        idleShape = await contents.executeJavaScript(`({
          idle: Boolean(document.querySelector('.compact-row--idle')),
          compact: Boolean(document.querySelector('.compact-row')),
          expanded: Boolean(document.querySelector('.expanded-shell')),
          toggle: Boolean(document.querySelector('.compact-row--idle a[href="joko-task-status://toggle"]')),
          ready: document.readyState
        })`, true);
        if (ambient.isDestroyed() || contents.isDestroyed()) break;
        compactHeight = ambient.getBounds().height;
        if (idleShape?.ready === "complete" && idleShape.idle && idleShape.compact && !idleShape.expanded
          && idleShape.toggle && compactHeight > 0 && compactHeight <= 64 && ambient.isVisible()
          && !contents.isLoadingMainFrame() && contents.getURL() === url
          && lifecycle?.findLast(entry => entry.event === "load-started") === load) {
          settled = true;
          break;
        }
      }
    }
    await waitForPackagedSmokePoll();
  }
  if (!ambient || !settled || ambient.isDestroyed() || !ambient.isVisible()) {
    throw new Error(`Native Task Status did not render its idle compact state (${JSON.stringify({
      ...idleShape, height: compactHeight, surface: macNativeTaskStatusHost?.surface()?.mode,
      lifecycle: ambient && packagedSmokeNativeTaskStatusLifecycle.get(ambient)
    })}).`);
  }
  const focusedBefore = BrowserWindow.getFocusedWindow();
  const originalCursor = process.platform === "darwin" ? screen.getCursorScreenPoint() : undefined;
  const compactBounds = ambient.getBounds();
  let cursorMoveAttempted = false;
  let checkFailed = false;
  try {
    const expansionDeadline = Date.now() + 5_000;
    await ambient.webContents.executeJavaScript(
      "document.querySelector('a[href=\"joko-task-status://toggle\"]')?.click(); true", true
    );
    while (Date.now() < expansionDeadline && !ambient.isDestroyed() && ambient.getBounds().height <= compactHeight) {
      await waitForPackagedSmokePoll();
    }
    const destroyed = ambient.isDestroyed();
    const expandedHeight = destroyed ? null : ambient.getBounds().height;
    const focusedAfter = BrowserWindow.getFocusedWindow();
    if (expandedHeight === null || expandedHeight <= compactHeight || focusedAfter !== focusedBefore) {
      const observation = {
        destroyed, compactHeight, expandedHeight, focusChanged: focusedAfter !== focusedBefore,
        before: focusedBefore === null ? "none" : focusedBefore === owner ? "owner" : focusedBefore === ambient ? "ambient" : "other",
        after: focusedAfter === null ? "none" : focusedAfter === owner ? "owner" : focusedAfter === ambient ? "ambient" : "other",
        pointerInside: !destroyed && pointIsInsideRectangle(screen.getCursorScreenPoint(), ambient.getBounds()),
        surfaceMode: macNativeTaskStatusHost?.surface()?.mode,
        lifecycle: packagedSmokeNativeTaskStatusLifecycle.get(ambient) ?? []
      };
      process.stdout.write(`JOKO_DESKTOP_SMOKE_TASK_STATUS_EXPANSION ${JSON.stringify(observation)}\n`);
      if (!destroyed && !ambient.webContents.isDestroyed() && packagedSmokeResultPath !== undefined) {
        try {
          const image = await waitForPackagedSmokeDeadline(ambient.webContents.capturePage(), 2_000, "Task Status failure capture");
          if (!image.isEmpty()) writeFileSync(`${packagedSmokeResultPath}.native-task-status.png`, image.toPNG(), { flag: "wx", mode: 0o600 });
        } catch { /* The original expansion/focus failure remains authoritative. */ }
      }
      throw new Error(`Native Task Status did not expand without changing application focus (${JSON.stringify(observation)}).`);
    }
    if (originalCursor !== undefined) {
      // The cursor helper can outlast the minimum expansion dwell. The
      // ordinary hover path can reopen the list when the pointer arrives.
      const point = {
        x: compactBounds.x + Math.floor(compactBounds.width / 2),
        y: compactBounds.y + Math.floor(compactHeight / 2)
      };
      cursorMoveAttempted = true;
      await movePackagedSmokeMacCursor(point);
      const pointerDeadline = Date.now() + 5_000;
      const expandedUnderPointer = (): boolean => !ambient.isDestroyed() && ambient.getBounds().height > compactHeight
        && pointIsInsideRectangle(screen.getCursorScreenPoint(), ambient.getBounds())
        && macNativeTaskStatusHost?.surface()?.policy === "manual";
      while (Date.now() < pointerDeadline && !expandedUnderPointer() && !ambient.isDestroyed()) await waitForPackagedSmokePoll();
      if (!expandedUnderPointer()) throw new Error("Native Task Status did not remain expanded under the scroll pointer.");
    }
    await owner.webContents.executeJavaScript(`(async () => {
      const sessions = Array.from({ length: 30 }, (_, index) => ({
        sessionId: "smoke-task-" + index, title: "Smoke task " + index, detail: "", phase: "running",
        activityLines: [], updatedAt: 30 - index
      }));
      await window.jokoDesktop.nativeTaskStatus.publish({
        ownerId: "desktop-smoke-task-status", revision: "2", locale: "en", sessions
      });
    })()`, true);
    const statusWindow = ambient;
    const verifyLastTask = async (scroll: boolean): Promise<void> => {
      const deadline = Date.now() + 5_000;
      let observation: { readonly reachable: boolean } | undefined;
      while (!statusWindow.isDestroyed() && Date.now() < deadline) {
        try {
          observation = await statusWindow.webContents.executeJavaScript(`(() => {
            const list = document.querySelector('.task-list');
            if (!list) return { reachable: false, list: false, expanded: !!document.querySelector('.expanded-shell') };
            const rows = list.children.length;
            const { scrollHeight, clientHeight } = list;
            if (${scroll} && rows === 30 && scrollHeight > clientHeight) list.scrollTop = scrollHeight;
            const last = list.lastElementChild?.querySelector('.focus-action');
            const matches = last?.getAttribute('href') === 'joko-task-status://focus?sessionId=smoke-task-29';
            const viewport = list.getBoundingClientRect();
            const rect = last?.getBoundingClientRect();
            const visible = !!rect && rect.height > 0 && rect.top >= viewport.top && rect.bottom <= viewport.bottom;
            return { rows, matches, visible, scrollHeight, clientHeight, scrollTop: list.scrollTop,
              reachable: rows === 30 && matches && visible && scrollHeight > clientHeight && list.scrollTop > 0 };
          })()`, true) as { readonly reachable: boolean };
          if (observation.reachable) return;
        } catch { /* The current document can be navigating after the publication. */ }
        await waitForPackagedSmokePoll();
      }
      const surface = macNativeTaskStatusHost?.surface();
      const state = { scroll, observation, destroyed: statusWindow.isDestroyed(),
        policy: surface?.policy, sessions: surface?.sessions.length };
      process.stdout.write(`JOKO_DESKTOP_SMOKE_TASK_STATUS_SCROLL ${JSON.stringify({
        ...state, lifecycle: packagedSmokeNativeTaskStatusLifecycle.get(statusWindow) ?? []
      })}\n`);
      throw new Error(`Native Task Status did not keep the last task reachable in its scrollable list (${JSON.stringify(state)}).`);
    };
    await verifyLastTask(true);
    await owner.webContents.executeJavaScript("window.jokoDesktop.nativeTaskStatus.setVisibleSessions([])", true);
    await verifyLastTask(false);
    recordPackagedSmokeProgress("native_task_status_scroll_retained");
    if (BrowserWindow.getFocusedWindow() !== focusedBefore) throw new Error("Native Task Status changed application focus during scrolling.");
  } catch (error) {
    checkFailed = true;
    throw error;
  } finally {
    if (cursorMoveAttempted && originalCursor !== undefined) await movePackagedSmokeMacCursor(originalCursor).catch((error: unknown) => {
      if (!checkFailed) throw error;
      process.stderr.write("JOKO_DESKTOP_SMOKE_CURSOR_RESTORE_FAILED\n");
    });
  }
  await owner.webContents.executeJavaScript(`(async () => {
    const bridge = window.jokoDesktop.nativeTaskStatus;
    const settings = await bridge.getSettings();
    await bridge.setSettings({ ...settings, enabled: false });
  })()`, true);
  if (!ambient.isDestroyed()) throw new Error("Native Task Status did not retire after opt-out.");
  recordPackagedSmokeProgress("native_task_status_preview_verified");
}

function safeSmokeError(error: unknown): string {
  return (error instanceof Error ? error.message : String(error ?? "unknown error"))
    .replace(/[\r\n\t]+/gu, " ")
    .slice(0, 500);
}

async function verifyPackagedSmokeInspectorWindow(owner: BrowserWindow): Promise<void> {
  if (owner.isDestroyed() || owner.webContents.isDestroyed()) {
    throw new Error("Packaged smoke owner window retired before Inspector verification.");
  }
  const preexistingInspector = inspectorWindow;
  if (preexistingInspector !== undefined) throw new Error("Packaged smoke Inspector existed before its first detach.");
  if (owner.isMinimized()) owner.restore();
  // The Windows smoke process is launched without an activation grant. Match
  // the real no-focus-theft restore path first, then request activation.
  owner.showInactive();
  owner.focus();
  await waitForPackagedSmokeInspectorCondition(
    () => owner.isVisible() && !owner.isMinimized(),
    "owner reveal before first detach"
  );
  await verifyPackagedSmokeInspectorMultipleWindows(owner);
  await installPackagedSmokeInspectorCloseObserver(owner);

  const initial = await openPackagedSmokeInspector(owner);
  await requestPackagedSmokeInspectorOpen(owner);
  if (inspectorWindow !== initial || initial.isDestroyed() || initial.isVisible()) {
    throw new Error("Packaged Inspector exposed or replaced its child before portal readiness.");
  }
  recordPackagedSmokeProgress("inspector_pending_reuse_remained_hidden");
  await inspectPackagedSmokeInspectorSurface(initial);
  await waitForPackagedSmokeInspectorState(initial,
    () => initial.isVisible() && !initial.isMinimized(), "initial reveal");
  await waitForPackagedSmokeInspectorCondition(() => initial.isFocused(), "initial focus");
  recordPackagedSmokeProgress("inspector_initial_ready");

  await requestPackagedSmokeInspectorMinimize(initial);
  await waitForPackagedSmokeInspectorState(initial, () => initial.isMinimized(), "pre-reuse minimize");
  owner.show();
  owner.focus();
  await waitForPackagedSmokeInspectorCondition(() => owner.isFocused(), "pre-reuse owner focus");
  if (!await requestPackagedSmokeInspectorActivation(owner)) {
    throw new Error("Packaged Inspector rejected activation from its focused exact owner.");
  }
  const reusedInspector = inspectorWindow;
  if (reusedInspector !== initial) throw new Error("Packaged Inspector did not reuse its exact owner occurrence.");
  await waitForPackagedSmokeInspectorState(initial,
    () => initial.isVisible() && !initial.isMinimized() && initial.isFocused(), "exact-owner activation");
  await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 300));
  if (initial.isDestroyed() || !initial.isVisible() || initial.isMinimized() || !initial.isFocused()) {
    throw new Error("Packaged Inspector activation did not remain usable after native focus settled.");
  }
  recordPackagedSmokeProgress("inspector_same_owner_reused");

  owner.hide();
  await waitForPackagedSmokeInspectorState(initial, () => !initial.isVisible(), "owner hide");
  owner.showInactive();
  await waitForPackagedSmokeInspectorState(initial, () => initial.isVisible(), "owner show");
  owner.minimize();
  await waitForPackagedSmokeInspectorState(initial, () => !initial.isVisible(), "owner minimize");
  owner.restore();
  owner.showInactive();
  await waitForPackagedSmokeInspectorState(initial, () => initial.isVisible(), "owner restore");
  recordPackagedSmokeProgress("inspector_owner_visibility_verified");

  initial.focus();
  await waitForPackagedSmokeInspectorCondition(() => initial.isFocused(), "user-close focus");
  const userCloseSurface = observePackagedSmokeInspectorSurfaceRetirement(initial, "user_close");
  let reloading: BrowserWindow;
  try {
    void initial.webContents.executeJavaScript(
      "(() => { void window.jokoInspectorDesktop?.window.close('user'); return true; })()",
      true
    ).catch(() => undefined);
    recordPackagedSmokeProgress("inspector_user_close_requested");
    await waitForPackagedSmokeInspectorDestroyed(initial, "user close");
    await waitForPackagedSmokeInspectorClosedCount(owner, 1);
    await waitForPackagedSmokeInspectorCondition(() => owner.isFocused(), "safe owner focus return");
    recordPackagedSmokeProgress("inspector_user_close_returned_focus");
    const reopenDeadline = Date.now() + 10_000;
    await userCloseSurface.wait(reopenDeadline);
    recordPackagedSmokeProgress("inspector_user_close_surface_retired");
    reloading = await openPackagedSmokeInspector(owner, initial, reopenDeadline);
  } finally { userCloseSurface.cancel(); }
  await inspectPackagedSmokeInspectorSurface(reloading);
  const foreground = new BrowserWindow({
    width: 320,
    height: 200,
    show: false,
    skipTaskbar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      safeDialogs: true,
      spellcheck: false
    }
  });
  await foreground.loadURL(INSPECTOR_WINDOW_URL);
  foreground.show();
  foreground.focus();
  await waitForPackagedSmokeInspectorCondition(() => foreground.isFocused(), "independent focus");
  if (await requestPackagedSmokeInspectorActivation(owner) || !foreground.isFocused() || reloading.isFocused()) {
    throw new Error("Packaged Inspector activation stole focus from a foreground window outside its owner.");
  }
  recordPackagedSmokeProgress("inspector_background_activation_rejected");
  const reloadSurface = observePackagedSmokeInspectorSurfaceRetirement(reloading, "owner_reload");
  let failing: BrowserWindow;
  try {
    await waitForPackagedSmokeOwnerDocument(owner, "reload", () => owner.reload());
    await waitForPackagedSmokeInspectorDestroyed(reloading, "owner reload");
    if (inspectorWindow !== undefined || inspectorWindowOwner !== undefined || inspectorWindowLifecycle !== undefined ||
      inspectorWindowOccurrence !== undefined) {
      throw new Error("Packaged Inspector retained stale state after owner reload.");
    }
    recordPackagedSmokeProgress("inspector_owner_reload_retired");
    await installPackagedSmokeInspectorCloseObserver(owner);
    owner.show();
    const reopenDeadline = Date.now() + 10_000;
    await reloadSurface.wait(reopenDeadline);
    recordPackagedSmokeProgress("inspector_owner_reload_surface_retired");
    failing = await openPackagedSmokeInspector(owner, reloading, reopenDeadline);
  } finally { reloadSurface.cancel(); }
  await inspectPackagedSmokeInspectorSurface(failing);
  foreground.show();
  foreground.focus();
  await waitForPackagedSmokeInspectorCondition(() => foreground.isFocused(), "pre-child-failure independent focus");
  // The window-created callback installed this occurrence after the earlier
  // retirement check. Retain its exact lifecycle across the failure callback.
  const failingLifecycle = inspectorWindowLifecycle as InspectorWindowLifecycle<BrowserWindow, BrowserWindow> | undefined;
  if (failingLifecycle === undefined || !failingLifecycle.owns(owner, failing)) {
    throw new Error("Inspector child failure had no exact captured lifecycle.");
  }
  const failedSurface = observePackagedSmokeInspectorSurfaceRetirement(failing, "child_failure");
  let crashing: BrowserWindow;
  try {
    const childFailureDispatched = (failing.webContents as unknown as {
      emit(event: string, eventObject: object, details: { readonly reason: "crashed"; readonly exitCode: number }): boolean;
    }).emit("render-process-gone", {}, { reason: "crashed", exitCode: 1 });
    if (!childFailureDispatched) throw new Error("Packaged Inspector child-failure event had no lifecycle listener.");
    if (failing.isDestroyed() || failingLifecycle.owns(owner, failing)) {
      throw new Error("Inspector child failure did not fence authority before deferred native retirement.");
    }
    await waitForPackagedSmokeInspectorDestroyed(failing, "child renderer failure");
    await waitForPackagedSmokeInspectorClosedCount(owner, 1);
    if (inspectorWindow !== undefined || inspectorWindowOwner !== undefined || inspectorWindowLifecycle !== undefined ||
      inspectorWindowOccurrence !== undefined) {
      throw new Error("Packaged Inspector retained stale state after child renderer failure.");
    }
    if (!foreground.isFocused() || owner.isFocused()) {
      throw new Error("Packaged Inspector child renderer failure stole focus from another application window.");
    }
    recordPackagedSmokeProgress("inspector_child_failure_notified_without_focus_theft");
    owner.show();
    const reopenDeadline = Date.now() + 10_000;
    await failedSurface.wait(reopenDeadline);
    recordPackagedSmokeProgress("inspector_child_failure_surface_retired");
    crashing = await openPackagedSmokeInspector(owner, failing, reopenDeadline);
  } finally { failedSurface.cancel(); }
  await inspectPackagedSmokeInspectorSurface(crashing);
  foreground.show();
  foreground.focus();
  await waitForPackagedSmokeInspectorCondition(() => foreground.isFocused(), "pre-crash independent focus");
  const ownerContents = owner.webContents;
  const ownerPid = ownerContents.getOSProcessId();
  const inspectorPid = crashing.webContents.getOSProcessId();
  const foregroundPid = foreground.webContents.getOSProcessId();
  recordPackagedSmokeProgress(`inspector_owner_crash_renderer_relationships:${JSON.stringify({
    ownerPid, inspectorPid, foregroundPid,
    ownerSharesInspector: ownerPid > 0 && ownerPid === inspectorPid,
    ownerSharesForeground: ownerPid > 0 && ownerPid === foregroundPid,
    inspectorSharesForeground: inspectorPid > 0 && inspectorPid === foregroundPid
  })}`);
  owner.once("closed", () => recordPackagedSmokeProgress("inspector_crash_owner_native_closed_event"));
  ownerContents.once("destroyed", () => recordPackagedSmokeProgress("inspector_crash_owner_web_contents_destroyed_event"));
  crashing.once("closed", () => recordPackagedSmokeProgress("inspector_crash_child_native_closed_event"));
  crashing.webContents.once("destroyed", () => recordPackagedSmokeProgress("inspector_crash_child_web_contents_destroyed_event"));
  foreground.once("closed", () => recordPackagedSmokeProgress("inspector_crash_foreground_native_closed_event"));
  foreground.webContents.once("destroyed", () => recordPackagedSmokeProgress("inspector_crash_foreground_web_contents_destroyed_event"));
  const ownerRendererLost = new Promise<void>((resolveLoss) => ownerContents.once("render-process-gone", () => resolveLoss()));
  if (process.platform === "win32") {
    // Crash IPC can remain pending in a background packaged renderer. Exercise
    // real process loss using the exact owner PID and its OS birth identity.
    const pid = ownerContents.getOSProcessId();
    if (pid < 1 || pid === process.pid || pid === foreground.webContents.getOSProcessId()) {
      throw new Error("Inspector smoke renderer is not an independent owned process.");
    }
    const identity = capturePackagedSmokeProcessBirthIdentitySync(pid);
    if (identity === undefined || ownerContents.isDestroyed() || ownerContents.getOSProcessId() !== pid
      || capturePackagedSmokeProcessBirthIdentitySync(pid) !== identity) {
      throw new Error("Inspector smoke renderer changed before process termination.");
    }
    recordPackagedSmokeProgress("inspector_owner_crash_native_signal_started");
    process.kill(pid, "SIGKILL");
    recordPackagedSmokeProgress("inspector_owner_crash_native_signal_returned");
  } else {
    recordPackagedSmokeProgress("inspector_owner_crash_native_request_started");
    ownerContents.forcefullyCrashRenderer();
    recordPackagedSmokeProgress("inspector_owner_crash_native_request_returned");
    recordPackagedSmokeProgress(`inspector_owner_crash_native_request_returned_at:${Date.now()}`);
  }
  try { await waitForPackagedSmokeDeadline(ownerRendererLost, 10_000, "Inspector owner renderer crash"); }
  catch (error) {
    recordPackagedSmokeProgress("inspector_owner_crash_wait_timed_out");
    throw error;
  }
  recordPackagedSmokeProgress("inspector_owner_renderer_gone");
  recordPackagedSmokeProgress("inspector_owner_crash_retirement_wait_started");
  await waitForPackagedSmokeInspectorDestroyed(crashing, "owner crash");
  recordPackagedSmokeProgress("inspector_owner_crash_retirement_observed");
  if (inspectorWindow !== undefined || inspectorWindowOwner !== undefined || inspectorWindowLifecycle !== undefined ||
    inspectorWindowOccurrence !== undefined) {
    throw new Error("Packaged Inspector retained stale state after owner crash.");
  }
  recordPackagedSmokeProgress("inspector_crash_foreground_native_destroy_started");
  foreground.destroy();
  recordPackagedSmokeProgress("inspector_crash_foreground_native_destroy_returned");
  recordPackagedSmokeProgress("inspector_owner_crash_retired");
  recordPackagedSmokeProgress("inspector_lifecycle_verified");
}

async function installPackagedSmokeInspectorCloseObserver(owner: BrowserWindow): Promise<void> {
  const installed = await owner.webContents.executeJavaScript(
    [
      "(() => {",
      "  const desktop = window.jokoDesktop;",
      "  if (typeof desktop?.inspectorWindow?.onClosed !== 'function') return false;",
      "  const state = { closed: 0 };",
      "  globalThis.__jokoInspectorSmoke = state;",
      "  desktop.inspectorWindow.onClosed(() => { state.closed += 1; });",
      "  return true;",
      "})()"
    ].join("\n"),
    true
  );
  if (installed !== true) throw new Error("Packaged Inspector close observer was unavailable.");
}

async function requestPackagedSmokeInspectorOpen(owner: BrowserWindow): Promise<boolean> {
  const opened = await owner.webContents.executeJavaScript(
    [
      "(() => {",
      `  const child = window.open(${JSON.stringify(INSPECTOR_WINDOW_URL)}, ${JSON.stringify(INSPECTOR_WINDOW_FRAME_NAME)}, ${JSON.stringify(INSPECTOR_WINDOW_FEATURES)});`,
      "  globalThis.__jokoInspectorSmoke.child = child;",
      "  return child !== null;",
      "})()"
    ].join("\n"),
    true
  );
  if (typeof opened !== "boolean") throw new Error("Packaged Inspector open returned an invalid result.");
  return opened;
}

async function requestPackagedSmokeInspectorActivation(owner: BrowserWindow): Promise<boolean> {
  const activated = await owner.webContents.executeJavaScript(
    "window.jokoDesktop?.inspectorWindow?.activate?.()",
    true
  );
  if (typeof activated !== "boolean") throw new Error("Packaged Inspector activation returned an invalid result.");
  return activated;
}

async function requestPackagedSmokeInspectorMinimize(window: BrowserWindow): Promise<void> {
  const minimized = await window.webContents.executeJavaScript(
    "(async () => { await window.jokoInspectorDesktop?.window.minimize(); return true; })()",
    true
  );
  if (minimized !== true) throw new Error("Packaged Inspector minimize bridge returned an invalid result.");
}

async function openPackagedSmokeInspector(
  owner: BrowserWindow,
  excluded?: BrowserWindow,
  originalDeadline?: number
): Promise<BrowserWindow> {
  const deadline = originalDeadline ?? Date.now() + 10_000;
  if (Date.now() >= deadline) {
    throw new Error("Packaged Inspector window did not become available.");
  }
  if (excluded !== undefined) {
    // Native closed/destroyed receipts can precede the opener's WindowProxy
    // retirement. Opening the same target then returns that stale proxy with
    // no new native child. Keep the original total reopen budget and observe
    // the captured proxy before making the single new window.open request.
    let retired = false;
    while (Date.now() < deadline) {
      retired = await waitForPackagedSmokeDeadline(owner.webContents.executeJavaScript(
        "globalThis.__jokoInspectorSmoke.child == null || globalThis.__jokoInspectorSmoke.child.closed === true",
        true
      ), Math.max(1, deadline - Date.now()), "Inspector original WindowProxy retirement") === true;
      if (retired) break;
      await waitForPackagedSmokePoll();
    }
    if (!retired) throw new Error("Packaged Inspector original WindowProxy did not retire before reopening.");
    recordPackagedSmokeProgress("inspector_original_renderer_proxy_retired");
  }
  if (Date.now() >= deadline) throw new Error("Packaged Inspector window did not become available.");
  const opened = await waitForPackagedSmokeDeadline(requestPackagedSmokeInspectorOpen(owner),
    Math.max(1, deadline - Date.now()), "Inspector reopening request");
  if (!opened) {
    throw new Error("Packaged Inspector window.open request was rejected.");
  }
  while (Date.now() < deadline) {
    const candidate = inspectorWindow;
    if (candidate !== undefined && candidate !== excluded && !candidate.isDestroyed() &&
      !candidate.webContents.isDestroyed() && inspectorWindowOwner === owner.webContents) return candidate;
    await waitForPackagedSmokePoll();
  }
  throw new Error("Packaged Inspector window did not become available.");
}

function observePackagedSmokeInspectorSurfaceRetirement(window: BrowserWindow, operation: string) {
  return observePackagedSmokeWindowRetirement({
    window, contents: window.webContents,
    observe: stage => recordPackagedSmokeProgress(`inspector_${operation}_${stage}:${Date.now()}`)
  });
}

async function verifyPackagedSmokeInspectorMultipleWindows(owner: BrowserWindow): Promise<void> {
  const names = ["1", "2"].map(value => `${INSPECTOR_WINDOW_FRAME_NAME}-${value.repeat(32)}`);
  try {
    for (const name of names) {
      const opened = await owner.webContents.executeJavaScript(`(() => {
        const child = window.open(${JSON.stringify(INSPECTOR_WINDOW_URL)}, ${JSON.stringify(name)}, ${JSON.stringify(INSPECTOR_WINDOW_FEATURES)});
        (globalThis.__jokoInspectorMulti ??= []).push(child); return child !== null;
      })()`, true);
      if (!opened) throw new Error("Packaged multi-tab Inspector rejected a distinct window.");
    }
    await waitForPackagedSmokeInspectorCondition(() => names.every(name => [...inspectorWindows.values()].some(entry => entry.frameName === name)), "multiple independent registrations");
    const entries = names.map(name => [...inspectorWindows.values()].find(entry => entry.frameName === name)!);
    if (entries[0]!.occurrence === entries[1]!.occurrence) throw new Error("Packaged Inspectors reused a window occurrence.");
    for (const entry of entries) await inspectPackagedSmokeInspectorSurface(entry.window, entry.occurrence);
    const second = entries[1]!;
    await second.window.webContents.executeJavaScript(`(() => {
      globalThis.__jokoInspectorCloseRequests = 0;
      window.jokoInspectorDesktop.window.onCloseRequested(() => { globalThis.__jokoInspectorCloseRequests++; });
    })()`, true);
    second.window.close();
    await waitForPackagedSmokeInspectorCondition(async () => !second.window.isDestroyed()
      && await second.window.webContents.executeJavaScript("globalThis.__jokoInspectorCloseRequests", true) === 1, "tab-close veto delivery");
    if (!inspectorWindows.has(second.window) || !second.lifecycle.owns(owner, second.window)) throw new Error("A tab-close request retired its vetoed window.");
    owner.hide();
    await waitForPackagedSmokeInspectorCondition(() => entries.every(entry => !entry.window.isVisible()), "all child windows follow owner hide");
    owner.showInactive();
    await waitForPackagedSmokeInspectorCondition(() => entries.every(entry => entry.window.isVisible()), "all ready child windows follow owner show");
    const first = entries[0]!;
    void first.window.webContents.executeJavaScript("window.jokoInspectorDesktop.window.close('passive')", true).catch(() => undefined);
    await waitForPackagedSmokeInspectorDestroyed(first.window, "first independent window retirement");
    const surviving = await second.window.webContents.executeJavaScript("window.jokoInspectorDesktop.window.identity()", true);
    if (surviving !== second.occurrence || inspectorWindows.get(second.window) !== second) throw new Error("Closing one Inspector invalidated another.");
    const { width: originalWidth, height: originalHeight } = second.window.getBounds();
    second.window.setSize(originalWidth === 420 ? 480 : 420, originalHeight);
    await waitForPackagedSmokeInspectorCondition(() => second.window.getBounds().width !== originalWidth,
      "surviving Inspector resize after its sibling closed");
    const { width, height } = second.window.getBounds();
    void second.window.webContents.executeJavaScript("window.jokoInspectorDesktop.window.close('passive')", true).catch(() => undefined);
    await waitForPackagedSmokeInspectorDestroyed(second.window, "second independent window retirement");
    if (inspectorWindows.size !== 0 || inspectorWindow !== undefined) throw new Error("Independent Inspectors retained retired native ownership.");
    const saved = JSON.parse(await readFile(join(app.getPath("userData"), INSPECTOR_WINDOW_STATE_FILE), "utf8")) as {
      readonly width?: unknown;
      readonly height?: unknown;
    };
    if (saved.width !== width || saved.height !== height) throw new Error("The surviving Inspector did not persist its new window size.");
    recordPackagedSmokeProgress("inspector_surviving_window_geometry_verified");
    recordPackagedSmokeProgress("inspector_multiple_windows_and_close_veto_verified");
  } finally {
    for (const entry of [...inspectorWindows.values()]) if (names.includes(entry.frameName)) destroyInspectorWindow(entry.window);
  }
}

async function inspectPackagedSmokeInspectorSurface(window: BrowserWindow, expectedOccurrence = inspectorWindowOccurrence): Promise<void> {
  const deadline = Date.now() + 10_000;
  let serialized: unknown;
  while (Date.now() < deadline && !window.isDestroyed()) {
    try {
      serialized = await window.webContents.executeJavaScript(
        [
          "(async () => {",
          "  const api = window.jokoInspectorDesktop;",
          "  const identity = await api?.window.identity?.();",
          "  return JSON.stringify({",
          "    hasGeneralDesktopBridge: window.jokoDesktop !== undefined,",
          "    keys: api === undefined ? [] : Object.keys(api).sort(),",
          "    windowKeys: api?.window === undefined ? [] : Object.keys(api.window).sort(),",
          "    selectionKeys: api?.selectionContextMenu === undefined ? [] : Object.keys(api.selectionContextMenu).sort(),",
          "    identity,",
          "    platform: api?.platform,",
          "    href: location.href",
          "  });",
          "})()"
        ].join("\n"),
        true
      );
      if (typeof serialized === "string") break;
    } catch { /* The initial about:blank document has not committed yet. */ }
    await waitForPackagedSmokePoll();
  }
  if (typeof serialized !== "string") throw new Error("Packaged Inspector bridge did not serialize its surface.");
  const value = JSON.parse(serialized) as {
    readonly hasGeneralDesktopBridge?: unknown;
    readonly keys?: unknown;
    readonly windowKeys?: unknown;
    readonly selectionKeys?: unknown;
    readonly identity?: unknown;
    readonly platform?: unknown;
    readonly href?: unknown;
  };
  if (value.hasGeneralDesktopBridge !== false || typeof value.platform !== "string" ||
    value.href !== INSPECTOR_WINDOW_URL || value.identity !== expectedOccurrence || !Array.isArray(value.keys) ||
    value.keys.join(",") !== "platform,selectionContextMenu,window" ||
    !Array.isArray(value.windowKeys) || value.windowKeys.join(",") !== "close,identity,minimize,onCloseRequested,ready,toggleMaximize" ||
    !Array.isArray(value.selectionKeys) || value.selectionKeys.join(",") !== "onAddToChat") {
    throw new Error("Packaged Inspector exposed a non-minimal preload surface.");
  }
  const ready = await window.webContents.executeJavaScript(
    "(async () => { await window.jokoInspectorDesktop.window.ready(); return true; })()",
    true
  );
  if (ready !== true) throw new Error("Packaged Inspector readiness bridge returned an invalid result.");
}

async function waitForPackagedSmokeInspectorClosedCount(owner: BrowserWindow, expected: number): Promise<void> {
  await waitForPackagedSmokeInspectorCondition(async () => {
    if (owner.isDestroyed() || owner.webContents.isDestroyed()) return false;
    const count = await owner.webContents.executeJavaScript("globalThis.__jokoInspectorSmoke?.closed", true);
    return count === expected;
  }, `close notification ${expected}`);
}

async function waitForPackagedSmokeInspectorState(
  window: BrowserWindow,
  predicate: () => boolean,
  operation: string
): Promise<void> {
  await waitForPackagedSmokeInspectorCondition(
    () => !window.isDestroyed() && predicate(),
    operation
  );
}

async function waitForPackagedSmokeInspectorCondition(
  predicate: () => boolean | Promise<boolean>,
  operation: string
): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await waitForPackagedSmokePoll();
  }
  if (operation === "owner crash") recordPackagedSmokeProgress("inspector_owner_crash_retirement_wait_timed_out");
  throw new Error(`Packaged Inspector did not finish ${operation}.`);
}

async function waitForPackagedSmokeInspectorDestroyed(window: BrowserWindow, operation: string): Promise<void> {
  if (window.isDestroyed()) return;
  await new Promise<void>((resolvePromise, rejectPromise) => {
    // Electron's native closed event is the retirement receipt. Do not poll
    // or otherwise access the BrowserWindow after receiving that event.
    const closed = (): void => { clearTimeout(timeout); resolvePromise(); };
    const timeout = setTimeout(() => {
      window.removeListener("closed", closed);
      if (operation === "owner crash") recordPackagedSmokeProgress("inspector_owner_crash_retirement_wait_timed_out");
      rejectPromise(new Error(`Packaged Inspector did not finish ${operation}.`));
    }, 5_000);
    try { window.once("closed", closed); }
    catch (error) { clearTimeout(timeout); rejectPromise(error); }
  });
}

function waitForPackagedSmokeOwnerDocument(
  window: BrowserWindow,
  operation: string,
  begin: () => void
): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const contents = window.webContents;
    const timeout = setTimeout(() => finish(new Error(`Packaged Inspector owner did not finish ${operation}.`)), 20_000);
    const loaded = (): void => finish();
    const failed = (_event: unknown, code: number, description: string): void => {
      finish(new Error(`Packaged Inspector owner ${operation} failed (${code} ${description}).`));
    };
    const finish = (error?: Error): void => {
      clearTimeout(timeout);
      contents.removeListener("dom-ready", loaded);
      contents.removeListener("did-fail-load", failed);
      if (error === undefined) resolvePromise(); else rejectPromise(error);
    };
    contents.once("dom-ready", loaded);
    contents.once("did-fail-load", failed);
    try { begin(); } catch (error: unknown) {
      finish(error instanceof Error ? error : new Error(`Packaged Inspector owner could not start ${operation}.`));
    }
  });
}

async function verifyPackagedSmokeRuntimeProcessMonitor(ownerWindow: BrowserWindow): Promise<void> {
  // Open the focusable monitor after the nonactivating Task Status journey.
  await ownerWindow.webContents.executeJavaScript(`(async () => {
    window.location.hash = '#/settings/about';
    const deadline = Date.now() + 5_000;
    const action = () => document.querySelector('[data-runtime-process-monitor-open]');
    while (!action() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
    const button = action();
    if (!(button instanceof HTMLButtonElement) || button.disabled) {
      throw new Error('The standalone runtime resource monitor action is unavailable.');
    }
    button.click();
  })()`, true);
  const initial = await waitForPackagedSmokeRuntimeProcessMonitor();
  const owner = runtimeProcessMonitorBroker.ownerForMonitor(initial.webContents);
  await inspectPackagedSmokeRuntimeProcessMonitorSurface(initial, owner);
  recordPackagedSmokeProgress("runtime_process_monitor_initial_ready");

  const sameOwner = parseDesktopRuntimeProcessMonitorOpenResult(
    await openRuntimeProcessMonitorWindow(ownerWindow, owner)
  );
  if (!sameOwner.focusedExisting || runtimeProcessMonitorWindow !== initial) {
    throw new Error("Packaged runtime diagnostics did not reuse its exact owner occurrence.");
  }
  recordPackagedSmokeProgress("runtime_process_monitor_same_owner_reused");

  const wrongOwner = Object.freeze({
    ...owner,
    snapshotGeneration: owner.snapshotGeneration === String(Number.MAX_SAFE_INTEGER)
      ? "1"
      : String(Number(owner.snapshotGeneration) + 1)
  });
  const rejected = await initial.webContents.executeJavaScript(
    [
      "(async () => {",
      "  try {",
      `    await window.jokoRuntimeProcessDiagnostics.request(${JSON.stringify({
        version: 1,
        requestId: "00000000-0000-4000-8000-000000000001",
        owner: wrongOwner,
        action: { kind: "refresh" }
      })});`,
      "    return false;",
      "  } catch { return true; }",
      "})()"
    ].join("\n"),
    true
  );
  if (rejected !== true) throw new Error("Packaged runtime diagnostics accepted a wrong owner occurrence.");
  recordPackagedSmokeProgress("runtime_process_monitor_wrong_owner_fenced");

  await waitForPackagedSmokeRuntimeMonitorDocument(initial, () => initial.reload());
  await inspectPackagedSmokeRuntimeProcessMonitorSurface(initial, owner);
  recordPackagedSmokeProgress("runtime_process_monitor_reload_recovered");

  void initial.webContents.executeJavaScript(
    "(() => { void window.jokoRuntimeProcessDiagnostics.window.close(); return true; })()",
    true
  ).catch(() => undefined);
  recordPackagedSmokeProgress("runtime_process_monitor_close_requested");
  const closeDeadline = Date.now() + 5_000;
  while (initial.isVisible() && Date.now() < closeDeadline) await waitForPackagedSmokePoll();
  if (initial.isDestroyed() || initial.isVisible() || runtimeProcessMonitorWindow !== initial) {
    throw new Error("Packaged runtime diagnostics close did not preserve its hidden cached window.");
  }
  const hiddenSamplingRejected = await initial.webContents.executeJavaScript(
    "(async () => { try { await window.jokoRuntimeProcessDiagnostics.sampleDesktop(); return false; } catch { return true; } })()",
    true
  );
  if (hiddenSamplingRejected !== true) {
    throw new Error("Packaged runtime diagnostics sampled Desktop processes while hidden.");
  }
  recordPackagedSmokeProgress("runtime_process_monitor_hidden_sampling_fenced");
  recordPackagedSmokeProgress("runtime_process_monitor_closed");

  const reopened = parseDesktopRuntimeProcessMonitorOpenResult(
    await openRuntimeProcessMonitorWindow(ownerWindow, owner)
  );
  if (!reopened.focusedExisting || runtimeProcessMonitorWindow !== initial) {
    throw new Error("Packaged runtime diagnostics close did not reuse its exact cached owner occurrence.");
  }
  const reopenedWindow = await waitForPackagedSmokeRuntimeProcessMonitor();
  await inspectPackagedSmokeRuntimeProcessMonitorSurface(reopenedWindow, owner);
  recordPackagedSmokeProgress("runtime_process_monitor_reopened");

  const replaced = parseDesktopRuntimeProcessMonitorOpenResult(
    await openRuntimeProcessMonitorWindow(ownerWindow, wrongOwner)
  );
  if (replaced.focusedExisting) {
    throw new Error("Packaged runtime diagnostics did not retire a different owner occurrence.");
  }
  const wrongOwnerWindow = await waitForPackagedSmokeRuntimeProcessMonitor(reopenedWindow);
  await waitForPackagedSmokeWindowDestroyed(reopenedWindow, "different owner replacement");
  await inspectPackagedSmokeRuntimeProcessMonitorSurface(wrongOwnerWindow, wrongOwner);
  recordPackagedSmokeProgress("runtime_process_monitor_different_owner_replaced");

  const restored = parseDesktopRuntimeProcessMonitorOpenResult(
    await openRuntimeProcessMonitorWindow(ownerWindow, owner)
  );
  if (restored.focusedExisting) {
    throw new Error("Packaged runtime diagnostics did not replace the synthetic owner occurrence.");
  }
  const restoredWindow = await waitForPackagedSmokeRuntimeProcessMonitor(wrongOwnerWindow);
  await waitForPackagedSmokeWindowDestroyed(wrongOwnerWindow, "owner restoration");
  await inspectPackagedSmokeRuntimeProcessMonitorSurface(restoredWindow, owner);
  recordPackagedSmokeProgress("runtime_process_monitor_owner_restored");
  await waitForPackagedSmokeRuntimeMonitorDocument(restoredWindow, () => restoredWindow.webContents.forcefullyCrashRenderer());
  await inspectPackagedSmokeRuntimeProcessMonitorSurface(restoredWindow, owner);
  recordPackagedSmokeProgress("runtime_process_monitor_crash_recovered");
  recordPackagedSmokeProgress("runtime_process_monitor_lifecycle_verified");
}

async function waitForPackagedSmokeRuntimeProcessMonitor(excluded?: BrowserWindow): Promise<BrowserWindow> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const candidate = runtimeProcessMonitorWindow;
    if (candidate !== undefined && candidate !== excluded && !candidate.isDestroyed() &&
      !candidate.webContents.isDestroyed() && isRuntimeProcessMonitorNavigation(candidate.webContents.getURL())) {
      // The packaged smoke host intentionally keeps its primary window hidden.
      // Exercise the same restore/show path as a repeated user open before
      // calling visibility-gated diagnostics from the dedicated window.
      if (!candidate.isVisible() || candidate.isMinimized()) showWindowFromTray(candidate);
      if (candidate.isVisible() && !candidate.isMinimized()) return candidate;
    }
    await waitForPackagedSmokePoll();
  }
  throw new Error("Packaged runtime diagnostics window did not become available.");
}

async function waitForPackagedSmokeWindowDestroyed(window: BrowserWindow, operation: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!window.isDestroyed() && Date.now() < deadline) await waitForPackagedSmokePoll();
  if (!window.isDestroyed()) throw new Error(`Packaged runtime diagnostics did not finish ${operation}.`);
}

async function inspectPackagedSmokeRuntimeProcessMonitorSurface(
  window: BrowserWindow,
  expectedOwner: DesktopRuntimeProcessMonitorOwner
): Promise<void> {
  const serialized = await window.webContents.executeJavaScript(
    [
      "(async () => {",
      "  const api = window.jokoRuntimeProcessDiagnostics;",
      "  return JSON.stringify({",
      "    hasGeneralDesktopBridge: window.jokoDesktop !== undefined,",
      "    keys: api === undefined ? [] : Object.keys(api).sort(),",
      "    windowKeys: api?.window === undefined ? [] : Object.keys(api.window).sort(),",
      "    version: api?.version,",
      "    platform: api?.platform,",
      "    owner: await api?.getOwner?.(),",
      "    desktopSample: await api?.sampleDesktop?.()",
      "  });",
      "})()"
    ].join("\n"),
    true
  );
  if (typeof serialized !== "string") throw new Error("Packaged runtime diagnostics bridge did not serialize its surface.");
  const value = JSON.parse(serialized) as {
    readonly hasGeneralDesktopBridge?: unknown;
    readonly keys?: unknown;
    readonly windowKeys?: unknown;
    readonly version?: unknown;
    readonly platform?: unknown;
    readonly owner?: unknown;
    readonly desktopSample?: unknown;
  };
  if (value.hasGeneralDesktopBridge !== false || value.version !== 1 || typeof value.platform !== "string" ||
    !Array.isArray(value.keys) || value.keys.join(",") !== "getOwner,onResponse,onRetired,platform,request,sampleDesktop,version,window" ||
    !Array.isArray(value.windowKeys) || value.windowKeys.join(",") !== "close,minimize,setZoomFactor,toggleMaximize") {
    throw new Error("Packaged runtime diagnostics exposed a non-minimal preload surface.");
  }
  const actualOwner = parseDesktopRuntimeProcessMonitorOwner(value.owner);
  if (!sameDesktopRuntimeProcessMonitorOwner(actualOwner, expectedOwner)) {
    throw new Error("Packaged runtime diagnostics lost its exact owner occurrence.");
  }
  const desktopSample = parseDesktopRuntimeProcessSample(value.desktopSample);
  if (!desktopSample.processes.some((process) => process.role === "main") ||
    !desktopSample.processes.some((process) => process.role === "renderer")) {
    throw new Error("Packaged runtime diagnostics did not project the active Desktop process roles.");
  }
}

function waitForPackagedSmokeRuntimeMonitorDocument(
  window: BrowserWindow,
  begin: () => void
): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const contents = window.webContents;
    const timeout = setTimeout(() => finish(new Error("Packaged runtime diagnostics document did not recover.")), 20_000);
    const loaded = (): void => finish();
    const failed = (_event: unknown, code: number, description: string): void => {
      finish(new Error(`Packaged runtime diagnostics document failed to load (${code} ${description}).`));
    };
    const finish = (error?: Error): void => {
      clearTimeout(timeout);
      contents.removeListener("did-finish-load", loaded);
      contents.removeListener("did-fail-load", failed);
      if (error === undefined) resolvePromise(); else rejectPromise(error);
    };
    contents.once("did-finish-load", loaded);
    contents.once("did-fail-load", failed);
    try { begin(); } catch (error: unknown) {
      finish(error instanceof Error ? error : new Error("Packaged runtime diagnostics recovery could not start."));
    }
  });
}

async function verifyPackagedSmokeFullscreen(window: BrowserWindow): Promise<void> {
  if (window.isDestroyed() || window.isFullScreen()) throw new Error("Packaged fullscreen smoke has no normal application window.");
  const invoke = (): Promise<unknown> => window.webContents.executeJavaScript(
    "window.jokoDesktop?.window?.toggleFullscreen?.()",
    true
  );
  const waitForState = async (expected: boolean): Promise<void> => {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && !window.isDestroyed() && window.isFullScreen() !== expected) {
      await waitForPackagedSmokePoll();
    }
    if (window.isDestroyed() || window.isFullScreen() !== expected) throw new Error("Packaged fullscreen state did not settle.");
  };
  try {
    if (await invoke() !== true) throw new Error("Packaged fullscreen bridge did not request entry.");
    await waitForState(true);
    if (await invoke() !== false) throw new Error("Packaged fullscreen bridge did not request exit.");
    await waitForState(false);
    recordPackagedSmokeProgress("application_fullscreen_round_trip");
  } finally {
    if (!window.isDestroyed() && window.isFullScreen()) window.setFullScreen(false);
  }
}

async function verifyPackagedSmokeSessionWindow(owner: BrowserWindow): Promise<void> {
  if (owner.isDestroyed() || owner.webContents.isDestroyed()) {
    throw new Error("Packaged smoke owner window retired before Task-window verification.");
  }
  const runtime = managedOrchestratorRuntime;
  if (managedOrchestratorStatus.state !== "ready" || runtime === undefined
    || managedOrchestratorConnection === undefined
    || !sameManagedOrchestratorConnection(managedOrchestratorStatus.connection, runtime.connection)
    || !sameManagedOrchestratorConnection(managedOrchestratorConnection, runtime.connection)) {
    throw new Error("Packaged smoke has no exact managed Orchestrator authority.");
  }
  const connection = runtime.connection;
  const taskOptions = {
    connection,
    displayName: "Packaged application-window task",
    providerOrigin: packagedSmokeProviderOrigin,
    readAuthKey: readCredential,
    isAuthorityCurrent: (candidate: DesktopManagedOrchestratorConnection) =>
      managedOrchestratorStatus.state === "ready"
      && managedOrchestratorRuntime === runtime
      && !managedOrchestratorExitFence.shutdownStarted
      && sameManagedOrchestratorConnection(managedOrchestratorStatus.connection, candidate)
      && managedOrchestratorConnection !== undefined
      && sameManagedOrchestratorConnection(managedOrchestratorConnection, candidate)
      && sameManagedOrchestratorConnection(runtime.connection, candidate)
  } satisfies PackagedSmokeTaskOptions;
  const task = await createPackagedSmokeTask(taskOptions);
  const taskOwner = { profileId: connection.profileId, sessionId: task.sessionId } as const;
  recordPackagedSmokeProgress("durable_task_created");
  if (!await preparePackagedSmokeTaskOwner(owner, task)) {
    throw new Error("Packaged smoke owner did not present the durable Task before drag verification.");
  }
  const taskWindow = await verifyPackagedSmokeTaskWindowDrag(owner, task, connection.profileId, connection.serverId);
  recordPackagedSmokeProgress("task_window_drag_open_requested");

  const openTaskWindows = [...sessionWindows.values()].filter((window) => !window.isDestroyed());
  if (taskWindow.isDestroyed() || openTaskWindows.length !== 1
    || openTaskWindows[0] !== taskWindow) {
    throw new Error("Packaged smoke duplicated or lost the Task-window owner.");
  }
  const taskContents = taskWindow.webContents;
  const mappedTaskOwner = sessionWindows.ownerForContents(taskContents);
  if (mappedTaskOwner?.profileId !== taskOwner.profileId || mappedTaskOwner.sessionId !== taskOwner.sessionId) {
    throw new Error("Packaged smoke Task window lost its main-process identity.");
  }
  await waitForPackagedSmokeTaskPresentation(taskWindow, task, taskOwner);
  if (process.platform === "win32" || process.platform === "darwin") await verifyPackagedSmokeFullscreen(taskWindow);
  if (sessionWindows.get(taskWindow.id) !== taskWindow) {
    throw new Error("Packaged smoke Task-window owner changed while its UI was loading.");
  }
  recordPackagedSmokeProgress("task_window_product_ready");
  let visibleTaskKey: string | undefined;
  if (nativeTaskStatusSupported) {
    const visibilityDeadline = Date.now() + 5_000;
    while (Date.now() < visibilityDeadline) {
      visibleTaskKey = findPackagedSmokeTaskVisibilityKey(connection, task,
        nativeTaskStatusVisibleSessionsByContents.get(taskContents) ?? []);
      if (visibleTaskKey !== undefined) break;
      await waitForPackagedSmokePoll();
    }
    if (visibleTaskKey === undefined) {
      throw new Error("Packaged smoke Task window did not publish its visible Task state.");
    }
  }
  await verifyPackagedSmokeSystemHandoff(owner, taskWindow, taskOwner);
  await assertPackagedSmokeTaskWindowProfileFence(taskWindow, taskOwner);
  if ([...sessionWindows.values()].filter((candidate) => !candidate.isDestroyed()).length !== 1) {
    throw new Error("Packaged smoke cross-profile request changed the Task-window set.");
  }
  recordPackagedSmokeProgress("task_window_cross_profile_fenced");

  if (nativeTaskStatusSupported) {
    assertPackagedSmokeTaskWindowOwner(taskWindow, taskOwner);
    if (visibleTaskKey === undefined || findPackagedSmokeTaskVisibilityKey(connection, task,
      nativeTaskStatusVisibleSessionsByContents.get(taskContents) ?? []) !== visibleTaskKey) {
      throw new Error("Packaged smoke Task window did not publish its visible Task state.");
    }
  }

  const originalDocument = await readPackagedSmokeTaskDocumentIdentity(taskWindow);
  if (nativeTaskStatusSupported && visibleTaskKey !== undefined) {
    const parentUrl = owner.webContents.getURL();
    const minimized = new Promise<void>(resolve => taskWindow.once("minimize", () => resolve()));
    taskWindow.minimize();
    await waitForPackagedSmokeDeadline(minimized, 5_000, "Task status window minimize");
    const focused = new Promise<void>(resolve => taskWindow.once("focus", () => resolve()));
    const reused = await owner.webContents.executeJavaScript(
      `window.jokoDesktop.nativeTaskStatus.focusTask(${JSON.stringify(visibleTaskKey)})`, true);
    if (reused !== true) throw new Error("Task status did not locate the original secondary window.");
    await waitForPackagedSmokeDeadline(focused, 5_000, "Task status original window focus");
    assertPackagedSmokeTaskWindowOwner(taskWindow, taskOwner);
    if (taskWindow.isMinimized() || !taskWindow.isFocused() || owner.webContents.getURL() !== parentUrl
      || await readPackagedSmokeTaskDocumentIdentity(taskWindow) !== originalDocument) {
      throw new Error("Task status changed the main route or replaced the original task document.");
    }
    recordPackagedSmokeProgress("task_status_reused_original_task_window");
  }
  taskContents.reload();
  await waitForPackagedSmokeTaskPresentation(taskWindow, task, taskOwner, originalDocument);
  assertPackagedSmokeTaskWindowOwner(taskWindow, taskOwner);
  recordPackagedSmokeProgress("task_window_reloaded_exact_owner");
  recordPackagedFullSmokeStage("task_window_original_reload_verified");
  if (process.platform === "darwin") await verifyPackagedSmokeMacHtmlClipboardRestore();
  if (process.platform === "win32") {
    const runId = await runPackagedSmokeTimelineTurn(taskOptions, task);
    recordPackagedSmokeProgress("timeline_generation_completed");
    await verifyPackagedSmokeTimelineSystemClipboard(taskWindow, task, runId);
  }

  const concurrentTaskOptions = {
    ...taskOptions,
    displayName: "Packaged concurrent application-window task",
    reuseConfiguredProvider: true
  } satisfies PackagedSmokeTaskOptions;
  const concurrentTask = await createPackagedSmokeTask(concurrentTaskOptions);
  const sharingClipboard = capturePackagedSmokeClipboard();
  let sharingInvitation: string | undefined;
  let sharingHost: ManagedOrchestratorRuntime | undefined;
  let sharingHostAuth: string | undefined;
  try {
    recordPackagedFullSmokeStage("task_sharing_started");
    await verifyPackagedSmokeTaskSharing({ window: owner, task: concurrentTask, serverId: connection.serverId,
      prepareOwner: () => preparePackagedSmokeTaskOwner(owner, concurrentTask),
      readClipboard: () => clipboard.readText("clipboard"),
      recordSurface: async surface => {
        if (packagedSmokeResultPath === undefined) throw new Error("The packaged smoke evidence owner is missing.");
        writeFileSync(`${packagedSmokeResultPath}.task-sharing-${surface}.png`,
          (await owner.webContents.capturePage()).toPNG(), { mode: 0o600 });
      },
      copiedInvitation: value => {
        sharingInvitation = value;
        recordPackagedFullSmokeStage("task_sharing_owner_invitation_copied");
      },
      guestLeft: () => recordPackagedFullSmokeStage("task_sharing_guest_left"),
      offerInvitation: handleDesktopDeepLinkUrl,
      createForeignInvitation: async () => {
        recordPackagedFullSmokeStage("task_sharing_foreign_bootstrap_started");
        const ports = await selectManagedOrchestratorPorts();
        const directory = join(app.getPath("userData"), "shared-task-host");
        sharingHost = await startManagedOrchestrator({
          orchestratorEntryPath: resolveManagedOrchestratorEntry(sourceDirectory, {
            packaged: app.isPackaged, resourcesPath: process.resourcesPath, developmentWorkspace: !app.isPackaged
          }),
          ...(!app.isPackaged ? { nodeImportPath: fileURLToPath(import.meta.resolve("tsx")) } : {}),
          resourcesDirectory: app.isPackaged ? process.resourcesPath : resolve(sourceDirectory, "..", "resources"),
          dataDirectory: join(directory, "orchestrator"),
          workspaceRoot: prepareDesktopManagedWorkspaceDirectory({ packagedSmoke: true,
            userDataDirectory: directory, documentsDirectory: app.getPath("documents") }),
          deviceId: randomUUID(), defaultDeviceName: "Packaged shared task host", appVersion: app.getVersion(),
          platform: process.platform, ...ports, environment: process.env, ephemeral: true
        });
        sharingHostAuth = sharingHost.takeAuthKey(); await sharingHost.commit();
        recordPackagedFullSmokeStage("task_sharing_foreign_bootstrap_committed");
        const host = sharingHost;
        const foreignOptions: PackagedSmokeTaskOptions = {
          connection: host.connection, displayName: "Packaged shared task", providerOrigin: taskOptions.providerOrigin,
          readAuthKey: async profileId => profileId === host.connection.profileId ? sharingHostAuth : undefined,
          isAuthorityCurrent: current => sharingHost === host && sameManagedOrchestratorConnection(current, host.connection)
        };
        const foreignTask = await createPackagedSmokeTask(foreignOptions);
        const invitation = await createPackagedSmokeTaskInvitation(foreignOptions, foreignTask);
        recordPackagedFullSmokeStage("task_sharing_foreign_invitation_ready");
        return { invitation, sessionId: foreignTask.sessionId, hostServerId: host.connection.serverId };
      } });
    recordPackagedSmokeProgress("task_sharing_management_guest_input_and_exit_passed");
    recordPackagedFullSmokeStage("task_sharing_owner_share_ended");
  } finally {
    sharingHostAuth = undefined;
    if (sharingHost !== undefined) {
      await sharingHost.stop();
      recordPackagedFullSmokeStage("task_sharing_foreign_host_stopped");
    }
    sharingHost = undefined;
    await restorePackagedSmokeClipboard(sharingClipboard,
      () => sharingInvitation !== undefined && clipboard.readText("clipboard") === sharingInvitation);
    sharingInvitation = undefined;
  }
  const concurrentOwner = { profileId: connection.profileId, sessionId: concurrentTask.sessionId } as const;
  if (!await preparePackagedSmokeTaskOwner(owner, concurrentTask)) {
    throw new Error("Packaged smoke owner did not present the concurrent durable Task.");
  }
  recordPackagedFullSmokeStage("task_window_concurrent_owner_ready");
  const concurrentWindow = await openPackagedSmokeTaskWindow(taskWindow, concurrentTask, connection.profileId);
  if (concurrentWindow.isDestroyed() || concurrentWindow === taskWindow) {
    throw new Error("Packaged smoke did not create an independent concurrent Task window.");
  }
  recordPackagedFullSmokeStage("task_window_concurrent_created");
  await Promise.all([
    waitForPackagedSmokeTaskPresentation(taskWindow, task, taskOwner),
    waitForPackagedSmokeTaskPresentation(concurrentWindow, concurrentTask, concurrentOwner)
  ]);
  assertPackagedSmokeTaskWindowOwner(taskWindow, taskOwner);
  assertPackagedSmokeTaskWindowOwner(concurrentWindow, concurrentOwner);
  if ([...sessionWindows.values()].filter((candidate) => !candidate.isDestroyed()).length !== 2) {
    throw new Error("Packaged smoke concurrent Task window set was inconsistent.");
  }
  recordPackagedSmokeProgress("task_windows_concurrent_exact_owners");

  const peerWindow = await openPackagedSmokeTaskWindow(owner, task, connection.profileId);
  await waitForPackagedSmokeTaskPresentation(peerWindow, task, taskOwner);
  assertPackagedSmokeTaskWindowOwner(peerWindow, taskOwner);
  const firstContext = sessionWindows.contextForContents(taskContents);
  const peerContext = sessionWindows.contextForContents(peerWindow.webContents);
  if (peerWindow === taskWindow || peerWindow.webContents === taskContents
    || firstContext === undefined || peerContext === undefined || firstContext.draftSlot === peerContext.draftSlot
    || [...sessionWindows.values()].filter((candidate) => !candidate.isDestroyed()).length !== 3) {
    throw new Error("Packaged smoke same-Session windows did not own independent Documents and draft slots.");
  }
  const exactWindows = new Set([taskWindow, peerWindow, concurrentWindow]);
  await assertPackagedSmokeTaskWindowProfileFence(peerWindow, taskOwner);
  assertPackagedSmokeTaskWindowSet(exactWindows);
  recordPackagedFullSmokeStage("task_window_peer_profile_fenced");

  const crashDraftText = "Joko task draft survives renderer recovery";
  const peerDraftText = "Joko same-session peer keeps its independent draft";
  await writePackagedSmokeTaskDraft(peerWindow, connection, task.sessionId, peerDraftText);
  recordPackagedFullSmokeStage("task_window_peer_draft_durable");
  await writePackagedSmokeTaskDraft(taskWindow, connection, task.sessionId, crashDraftText);
  recordPackagedFullSmokeStage("task_window_original_draft_durable");
  // Each write above already waited for its own saved badge and verified
  // IndexedDB. The earlier window's badge can expire during the second write.
  await waitForPackagedSmokeTaskDraft(peerWindow, peerDraftText, false);
  const firstDocument = await readPackagedSmokeTaskDocumentIdentity(taskWindow);
  const concurrentDocument = await readPackagedSmokeTaskDocumentIdentity(concurrentWindow);
  const previousPeerDocument = await readPackagedSmokeTaskDocumentIdentity(peerWindow);
  recordPackagedFullSmokeStage("task_window_peer_reload_started");
  peerWindow.webContents.reload();
  await Promise.all([
    waitForPackagedSmokeTaskPresentation(peerWindow, task, taskOwner, previousPeerDocument),
    waitForPackagedSmokeTaskPresentation(taskWindow, task, taskOwner),
    waitForPackagedSmokeTaskPresentation(concurrentWindow, concurrentTask, concurrentOwner)
  ]);
  recordPackagedFullSmokeStage("task_window_peer_reload_loaded");
  await waitForPackagedSmokeTaskDraft(peerWindow, peerDraftText, false);
  await waitForPackagedSmokeTaskDraft(taskWindow, crashDraftText, false);
  if (await readPackagedSmokeTaskDocumentIdentity(taskWindow) !== firstDocument
    || await readPackagedSmokeTaskDocumentIdentity(concurrentWindow) !== concurrentDocument) {
    throw new Error("Reloading a same-Session window replaced a peer Document.");
  }
  const peerDocument = await readPackagedSmokeTaskDocumentIdentity(peerWindow);
  assertPackagedSmokeTaskWindowSet(exactWindows);
  recordPackagedSmokeProgress("task_windows_same_session_independent_documents");
  recordPackagedFullSmokeStage("task_window_peer_reload_verified");

  if (taskWindow.isMinimized()) taskWindow.restore();
  const taskFocused = taskWindow.isFocused() ? Promise.resolve() : new Promise<void>(resolve => taskWindow.once("focus", () => resolve()));
  taskWindow.show();
  taskWindow.focus();
  await waitForPackagedSmokeDeadline(taskFocused, 5_000, "Task room preview focus");
  const roomPreviewId = randomUUID(), roomPreviewTitle = `Joko recovery preview ${roomPreviewId}.html`;
  const priorWindows = new Set(BrowserWindow.getAllWindows());
  const openedPreview = await taskContents.executeJavaScript(`window.jokoDesktop.partnerNetworkHtml.open({
    requestId: ${JSON.stringify(roomPreviewId)}, name: ${JSON.stringify(roomPreviewTitle)},
    bytes: new TextEncoder().encode("<p>Preview for renderer recovery.</p>")
  })`, true);
  const previewWindow = BrowserWindow.getAllWindows().find(candidate => !priorWindows.has(candidate) && !candidate.isDestroyed()
    && candidate.webContents.getURL().endsWith(".preview.joko.localhost/document.html"));
  const originalFileScope = nativeFileActionScopes.get(taskContents);
  if (openedPreview !== true || previewWindow === undefined || !originalFileScope?.isCurrent()) {
    throw new Error("The packaged Task did not open an isolated preview under its current document.");
  }
  const previewClosed = new Promise<void>(resolve => previewWindow.once("closed", () => resolve()));
  const rendererLost = new Promise<void>((resolveLoss) => taskContents.once("render-process-gone", () => resolveLoss()));
  recordPackagedFullSmokeStage("task_window_crash_requested");
  taskContents.forcefullyCrashRenderer();
  await waitForPackagedSmokeDeadline(rendererLost, 10_000, "Task renderer crash");
  recordPackagedFullSmokeStage("task_window_crash_observed");
  if (nativeFileActionScopes.get(taskContents) === originalFileScope || originalFileScope.isCurrent()) {
    throw new Error("The packaged Task renderer crash retained its original file action scope.");
  }
  await waitForPackagedSmokeDeadline(previewClosed, 5_000, "Room preview retirement after the Task renderer crash");
  await Promise.all([
    waitForPackagedSmokeTaskPresentation(taskWindow, task, taskOwner, firstDocument),
    waitForPackagedSmokeTaskPresentation(peerWindow, task, taskOwner),
    waitForPackagedSmokeTaskPresentation(concurrentWindow, concurrentTask, concurrentOwner)
  ]);
  recordPackagedFullSmokeStage("task_window_crash_reload_loaded");
  await waitForPackagedSmokeTaskDraft(taskWindow, crashDraftText, false);
  await waitForPackagedSmokeTaskDraft(peerWindow, peerDraftText, false);
  const renewedPreview = await taskContents.executeJavaScript(`window.jokoDesktop.partnerNetworkHtml.renew(${JSON.stringify(roomPreviewId)})`);
  const recoveredFileScope = nativeFileActionScopes.get(taskContents);
  if (renewedPreview !== false || recoveredFileScope === originalFileScope || !recoveredFileScope?.isCurrent()) {
    throw new Error("The recovered Task document did not acquire an independent file action scope.");
  }
  recordPackagedSmokeProgress("task_window_file_scope_retired_on_crash");
  assertPackagedSmokeTaskWindowOwner(taskWindow, taskOwner);
  assertPackagedSmokeTaskWindowOwner(peerWindow, taskOwner);
  assertPackagedSmokeTaskWindowOwner(concurrentWindow, concurrentOwner);
  assertPackagedSmokeTaskWindowSet(exactWindows);
  if (await readPackagedSmokeTaskDocumentIdentity(peerWindow) !== peerDocument
    || await readPackagedSmokeTaskDocumentIdentity(concurrentWindow) !== concurrentDocument) {
    throw new Error("Crashing one Task renderer replaced another live Document.");
  }
  recordPackagedSmokeProgress("task_window_crash_recovered_exact_owner");
  recordPackagedSmokeProgress("task_draft_recovered_after_renderer_crash");
  recordPackagedFullSmokeStage("task_window_crash_recovery_verified");

  await closePackagedSmokeTaskWindow(taskWindow, taskOwner);
  recordPackagedSmokeProgress("task_window_close_retirement_verified");
  await Promise.all([
    waitForPackagedSmokeTaskPresentation(peerWindow, task, taskOwner),
    waitForPackagedSmokeTaskPresentation(concurrentWindow, concurrentTask, concurrentOwner)
  ]);
  recordPackagedSmokeProgress("task_window_close_peer_presentations_verified");
  await waitForPackagedSmokeTaskDraft(peerWindow, peerDraftText, false);
  recordPackagedSmokeProgress("task_window_close_peer_draft_verified");
  assertPackagedSmokeTaskWindowOwner(peerWindow, taskOwner);
  assertPackagedSmokeTaskWindowOwner(concurrentWindow, concurrentOwner);
  assertPackagedSmokeTaskWindowSet(new Set([peerWindow, concurrentWindow]));
  if (await readPackagedSmokeTaskDocumentIdentity(peerWindow) !== peerDocument
    || await readPackagedSmokeTaskDocumentIdentity(concurrentWindow) !== concurrentDocument) {
    throw new Error("Closing one Task window replaced another live Document.");
  }
  if (owner.isDestroyed() || owner.webContents.isDestroyed()) {
    throw new Error("Closing one packaged Task window retired another application window.");
  }
  recordPackagedSmokeProgress("task_window_closed_without_peer_loss");

  recordPackagedSmokeProgress(`task_window_durable_recheck_started:${Date.now()}`);
  await Promise.all([
    verifyPackagedSmokeTask(taskOptions, task),
    verifyPackagedSmokeTask(concurrentTaskOptions, concurrentTask)
  ]);
  recordPackagedSmokeProgress(`task_window_durable_recheck_completed:${Date.now()}`);
  // Closing the crashed Task can leave the other Task in front of the main
  // window. Return to the original document before driving its two routes.
  await focusPackagedSmokeTaskDocument(owner, "main");
  recordPackagedFullSmokeStage("task_window_main_refocused");
  const originalTaskVisible = await preparePackagedSmokeTaskOwner(owner, task);
  if (originalTaskVisible) recordPackagedSmokeProgress(`task_window_original_task_visible_in_main:${Date.now()}`);
  if (!originalTaskVisible || !await preparePackagedSmokeTaskOwner(owner, concurrentTask)) {
    throw new Error("Closing a packaged Task window removed accepted durable Tasks from the owner product UI.");
  }
  recordPackagedSmokeProgress(`task_window_concurrent_task_visible_in_main:${Date.now()}`);
  await closePackagedSmokeTaskWindow(peerWindow, taskOwner);
  recordPackagedSmokeProgress(`task_window_same_session_peer_closed:${Date.now()}`);
  await waitForPackagedSmokeTaskPresentation(concurrentWindow, concurrentTask, concurrentOwner);
  recordPackagedSmokeProgress(`task_window_concurrent_task_still_visible:${Date.now()}`);
  await closePackagedSmokeTaskWindow(concurrentWindow, concurrentOwner);
  if ([...sessionWindows.values()].some((candidate) => !candidate.isDestroyed())) {
    throw new Error("Packaged smoke retained a Task window after isolated cleanup.");
  }
  recordPackagedSmokeProgress("task_windows_closed_cleanly");
  recordPackagedSmokeProgress("durable_task_reverified");
}

const PACKAGED_SMOKE_PNG_SIGNATURE = "89504e470d0a1a0a";
const PACKAGED_SMOKE_MAC_HTML_FORMAT = "public.html";

interface PackagedSmokeClipboardSnapshot {
  readonly formats: readonly string[];
  readonly text: string;
  readonly html: string;
  readonly macHtml?: Buffer;
  readonly rtf: string;
  readonly bookmark: Readonly<{ title: string; url: string }>;
  readonly image?: NativeImage;
}

async function verifyPackagedSmokeMacHtmlClipboardRestore(): Promise<void> {
  const original = capturePackagedSmokeClipboard();
  const plain = `joko-smoke-plain-${randomUUID()}`;
  const rich = `joko-smoke-rich-${randomUUID()}`;
  const replacement = `joko-smoke-replacement-${randomUUID()}`;
  try {
    clipboard.writeText(plain, "clipboard");
    const plainSnapshot = capturePackagedSmokeClipboard();
    if (plainSnapshot.text !== plain || plainSnapshot.macHtml !== undefined) {
      throw new Error("Packaged smoke did not establish its plain clipboard fixture.");
    }
    clipboard.writeText(replacement, "clipboard");
    await restorePackagedSmokeClipboard(plainSnapshot, () => clipboard.readText("clipboard") === replacement);
    assertPackagedSmokeTextClipboard(plain);

    clipboard.write({ text: rich, html: `<meta charset='utf-8'><strong>${rich} 测试</strong>` }, "clipboard");
    const richSnapshot = capturePackagedSmokeClipboard();
    if (richSnapshot.text !== rich || !richSnapshot.macHtml?.byteLength) {
      throw new Error("Packaged smoke did not establish its native HTML clipboard fixture.");
    }
    clipboard.writeText(replacement, "clipboard");
    await restorePackagedSmokeClipboard(richSnapshot, () => clipboard.readText("clipboard") === replacement);
    assertPackagedSmokeTextClipboard(rich);
    recordPackagedFullSmokeStage("macos_plain_and_native_html_clipboard_round_trips_verified");
  } finally {
    await restorePackagedSmokeClipboard(original, () => [plain, rich, replacement].includes(clipboard.readText("clipboard")));
  }
}

interface PackagedSmokeClipboardFingerprint {
  readonly text: string;
  readonly imageSha256: string;
}

async function verifyPackagedSmokeTimelineSystemClipboard(window: BrowserWindow, task: PackagedSmokeTask, runId: string): Promise<void> {
  const fixture = { ...packagedSmokeTimelineClipboardFixture(), sessionId: task.sessionId, generation: task.generation.toString(), runId };
  const systemClipboardFixture = Object.freeze({
    codeText: packagedSmokeSystemClipboardText(fixture.codeText, process.platform),
    mermaidText: packagedSmokeSystemClipboardText(fixture.mermaidSource, process.platform),
    tableText: packagedSmokeSystemClipboardText(fixture.tableText, process.platform),
    mathText: packagedSmokeSystemClipboardText(fixture.mathText, process.platform)
  });
  if (window.isDestroyed() || window.webContents.isDestroyed()) {
    throw new Error("Packaged smoke Timeline clipboard owner retired before verification.");
  }
  const writerContents = window.webContents;
  const writerFrame = writerContents.mainFrame;
  const assertDocumentOwner = (): void => {
    if (window.isDestroyed() || writerContents.isDestroyed() || window.webContents !== writerContents
      || writerContents.mainFrame !== writerFrame || !window.isFocused()) {
      throw new Error("Packaged smoke Timeline clipboard owner changed while its blocks settled.");
    }
  };
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
  const focusDeadline = Date.now() + 5_000;
  while (!window.isFocused() && Date.now() < focusDeadline) await waitForPackagedSmokePoll();
  if (!window.isFocused()) throw new Error("Packaged smoke Timeline clipboard owner did not become focused.");

  // Foregrounding the task can remount its timeline. Verify the complete turn
  // in the focused document before taking ownership of the system clipboard.
  const verifyTurn = (action?: TimelineCopyAction) => verifyPackagedSmokeTimeline(
    fixture, assertDocumentOwner, script => writerFrame.executeJavaScript(script, true), waitForPackagedSmokePoll, action
  );
  await verifyTurn();
  const snapshot = capturePackagedSmokeClipboard();
  const sentinel = `joko-packaged-smoke-clipboard-${randomUUID()}`;
  let copyActionsSettled = false;
  try {
    clipboard.writeText(sentinel, "clipboard");
    if (clipboard.readText("clipboard") !== sentinel || !clipboard.readImage("clipboard").isEmpty()) {
      throw new Error("Packaged smoke could not establish its system clipboard sentinel.");
    }
    await verifyTurn({
      blockSelector: ".timeline-code-block",
      buttonSelector: ":scope > button.timeline-code-block__copy",
      assertClipboardOwner: () => assertPackagedSmokeTextClipboard(sentinel)
    });
    await waitForPackagedSmokeTimelineTextClipboard(
      window,
      ".timeline-code-block",
      ":scope > button.timeline-code-block__copy",
      systemClipboardFixture.codeText
    );
    recordPackagedSmokeProgress("timeline_code_system_clipboard_verified");

    await verifyTurn({
      blockSelector: ".timeline-mermaid",
      buttonSelector: ":scope > .timeline-mermaid__toolbar > button.timeline-mermaid__copy",
      assertClipboardOwner: () => assertPackagedSmokeTextClipboard(systemClipboardFixture.codeText)
    });
    const mermaidFingerprint = await waitForPackagedSmokeTimelineClipboard(
      window,
      ".timeline-mermaid",
      ":scope > .timeline-mermaid__toolbar > button.timeline-mermaid__copy",
      systemClipboardFixture.mermaidText
    );
    recordPackagedSmokeProgress("timeline_mermaid_system_clipboard_verified");

    await verifyTurn({
      blockSelector: ".timeline-copy-block--table",
      buttonSelector: ":scope > button.timeline-copy-block__button:not(.timeline-copy-block__annotate)",
      assertClipboardOwner: () => assertPackagedSmokeClipboardFingerprint(mermaidFingerprint)
    });
    const tableFingerprint = await waitForPackagedSmokeTimelineClipboard(
      window,
      ".timeline-copy-block--table",
      ":scope > button.timeline-copy-block__button:not(.timeline-copy-block__annotate)",
      systemClipboardFixture.tableText,
      [mermaidFingerprint.imageSha256]
    );
    recordPackagedSmokeProgress("timeline_table_system_clipboard_verified");

    await verifyTurn({
      blockSelector: ".timeline-copy-block--math",
      buttonSelector: ":scope > button.timeline-copy-block__button:not(.timeline-copy-block__annotate)",
      assertClipboardOwner: () => assertPackagedSmokeClipboardFingerprint(tableFingerprint)
    });
    const mathFingerprint = await waitForPackagedSmokeTimelineClipboard(
      window,
      ".timeline-copy-block--math",
      ":scope > button.timeline-copy-block__button:not(.timeline-copy-block__annotate)",
      systemClipboardFixture.mathText,
      [mermaidFingerprint.imageSha256, tableFingerprint.imageSha256]
    );
    copyActionsSettled = true;
    if (new Set([
      mermaidFingerprint.imageSha256,
      tableFingerprint.imageSha256,
      mathFingerprint.imageSha256
    ]).size !== 3) {
      throw new Error("Packaged smoke Timeline image Copy actions did not produce distinct PNG payloads.");
    }
    recordPackagedSmokeProgress("timeline_math_system_clipboard_verified");
  } finally {
    await cleanupPackagedSmokeClipboard({
      writesKnownSettled: copyActionsSettled,
      waitForWritesToSettle: () => waitForPackagedSmokeTimelineCopyActionsToSettle(window),
      retireWriter: () => retirePackagedSmokeTimelineClipboardWriter(window, writerContents),
      ownsCurrentClipboard: () => packagedSmokeClipboardIsOwned(
        sentinel,
        [systemClipboardFixture.mermaidText, systemClipboardFixture.tableText, systemClipboardFixture.mathText],
        [systemClipboardFixture.codeText]
      ),
      restorePreviousClipboard: () => restorePackagedSmokeClipboard(snapshot, () => (
        packagedSmokeClipboardIsOwned(
          sentinel,
          [systemClipboardFixture.mermaidText, systemClipboardFixture.tableText, systemClipboardFixture.mathText],
          [systemClipboardFixture.codeText]
        )
      ))
    });
  }
}

async function retirePackagedSmokeTimelineClipboardWriter(
  window: BrowserWindow,
  writerContents: WebContents
): Promise<void> {
  const contentsDestroyed = writerContents.isDestroyed()
    ? Promise.resolve()
    : new Promise<void>((resolveDestroyed) => writerContents.once("destroyed", resolveDestroyed));
  const windowClosed = window.isDestroyed()
    ? Promise.resolve()
    : new Promise<void>((resolveClosed) => window.once("closed", resolveClosed));
  if (!window.isDestroyed()) window.destroy();
  await Promise.all([contentsDestroyed, windowClosed]);
}

function packagedSmokeTimelineClipboardFixture(): Readonly<{
  codeText: string;
  mermaidSource: string;
  tableText: string;
  mathSource: string;
  mathText: string;
}> {
  if (packagedSmokeClipboardNonce === undefined) {
    throw new Error("Packaged smoke Timeline clipboard owner nonce is unavailable.");
  }
  const codeSource = [
    `const owner = "${packagedSmokeClipboardNonce}";`,
    "console.log(owner);"
  ].join("\n");
  const mermaidSource = [
    "flowchart LR",
    `  A["${packagedSmokeClipboardNonce}"] --> B["Clipboard"]`
  ].join("\n");
  const mathSource = `x_{${packagedSmokeClipboardNonce}}=1`;
  return Object.freeze({
    codeText: `${codeSource}\n`,
    mermaidSource,
    tableText: `Kind\tValue\nAlpha\tBeta\nOwner\t${packagedSmokeClipboardNonce}`,
    mathSource,
    mathText: `$$\n${mathSource}\n$$`
  });
}

async function waitForPackagedSmokeTimelineTextClipboard(
  window: BrowserWindow,
  blockSelector: string,
  buttonSelector: string,
  expectedText: string
): Promise<void> {
  const deadline = Date.now() + 20_000;
  let lastObservation = "unavailable";
  while (Date.now() < deadline) {
    const state = await packagedSmokeTimelineCopyActionState(window, blockSelector, buttonSelector);
    if (state === "failed") throw new Error(`Packaged smoke ${blockSelector} Copy action failed.`);
    const text = clipboard.readText("clipboard");
    const imageEmpty = clipboard.readImage("clipboard").isEmpty();
    lastObservation = JSON.stringify({
      state,
      textMatches: text === expectedText,
      textLength: text.length,
      textSha256: createHash("sha256").update(text).digest("hex"),
      expectedTextSha256: createHash("sha256").update(expectedText).digest("hex"),
      imageEmpty,
      formats: clipboard.availableFormats("clipboard")
    });
    if (state === "settled" && text === expectedText && imageEmpty) return;
    await waitForPackagedSmokePoll();
  }
  throw new Error(
    `Packaged smoke ${blockSelector} system clipboard did not contain only the exact text (${lastObservation}).`
  );
}

async function waitForPackagedSmokeTimelineClipboard(
  window: BrowserWindow,
  blockSelector: string,
  buttonSelector: string,
  expectedText: string,
  previousImageHashes: readonly string[] = []
): Promise<PackagedSmokeClipboardFingerprint> {
  const deadline = Date.now() + 20_000;
  let lastObservation = "unavailable";
  while (Date.now() < deadline) {
    const state = await packagedSmokeTimelineCopyActionState(window, blockSelector, buttonSelector);
    if (state === "failed") throw new Error(`Packaged smoke ${blockSelector} Copy action failed.`);
    const image = clipboard.readImage("clipboard");
    const text = clipboard.readText("clipboard");
    const size = image.getSize();
    const png = image.isEmpty() ? Buffer.alloc(0) : image.toPNG();
    // New text alone must not accept the preceding PNG. Keep the distinct-image
    // requirement inside this Copy action's existing observation deadline.
    const imageSha256 = createHash("sha256").update(png).digest("hex");
    const distinctImage = !previousImageHashes.includes(imageSha256);
    const validPng = !image.isEmpty() && size.width >= 1 && size.height >= 1 && png.byteLength > 8
      && png.subarray(0, 8).toString("hex") === PACKAGED_SMOKE_PNG_SIGNATURE
      && !nativeImage.createFromBuffer(png).isEmpty();
    lastObservation = JSON.stringify({
      state,
      textMatches: text === expectedText,
      textLength: text.length,
      textSha256: createHash("sha256").update(text).digest("hex"),
      expectedTextSha256: createHash("sha256").update(expectedText).digest("hex"),
      imageEmpty: image.isEmpty(),
      imageSize: size,
      pngBytes: png.byteLength,
      imageSha256,
      distinctImage,
      validPng,
      formats: clipboard.availableFormats("clipboard")
    });
    if (state === "settled" && text === expectedText && !image.isEmpty() && distinctImage) {
      if (!validPng) {
        throw new Error(`Packaged smoke ${blockSelector} system clipboard PNG was invalid.`);
      }
      return Object.freeze({
        text: expectedText,
        imageSha256
      });
    }
    await waitForPackagedSmokePoll();
  }
  throw new Error(
    `Packaged smoke ${blockSelector} system clipboard did not contain the exact PNG and text (${lastObservation}).`
  );
}

async function packagedSmokeTimelineCopyActionState(
  window: BrowserWindow,
  blockSelector: string,
  buttonSelector: string
): Promise<"pending" | "settled" | "failed" | "unavailable"> {
  if (window.isDestroyed() || window.webContents.isDestroyed()) return "unavailable";
  const state = await window.webContents.executeJavaScript([
    "(() => {",
    `  const block = document.querySelector(${JSON.stringify(`.message-assistant__body ${blockSelector}`)});`,
    "  if (!block) return 'unavailable';",
    "  if (block.querySelector('[role=\"alert\"]')) return 'failed';",
    `  const button = block.querySelector(${JSON.stringify(buttonSelector)});`,
    "  if (!(button instanceof HTMLButtonElement)) return 'unavailable';",
    "  return button.getAttribute('aria-busy') === 'true' ? 'pending' : 'settled';",
    "})()"
  ].join("\n"), true) as unknown;
  return state === "pending" || state === "settled" || state === "failed" ? state : "unavailable";
}

async function waitForPackagedSmokeTimelineCopyActionsToSettle(window: BrowserWindow): Promise<boolean> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const states = await Promise.all([
      packagedSmokeTimelineCopyActionState(window, ".timeline-code-block", ":scope > button.timeline-code-block__copy"),
      packagedSmokeTimelineCopyActionState(
        window,
        ".timeline-mermaid",
        ":scope > .timeline-mermaid__toolbar > button.timeline-mermaid__copy"
      ),
      packagedSmokeTimelineCopyActionState(
        window,
        ".timeline-copy-block--table",
        ":scope > button.timeline-copy-block__button:not(.timeline-copy-block__annotate)"
      ),
      packagedSmokeTimelineCopyActionState(
        window,
        ".timeline-copy-block--math",
        ":scope > button.timeline-copy-block__button:not(.timeline-copy-block__annotate)"
      )
    ]);
    if (states.every((state) => state === "settled" || state === "failed")) return true;
    if (states.includes("unavailable")) return false;
    await waitForPackagedSmokePoll();
  }
  return false;
}

function assertPackagedSmokeClipboardFingerprint(expected: PackagedSmokeClipboardFingerprint): void {
  if (!packagedSmokeClipboardMatchesFingerprint(expected)) {
    throw new Error("Packaged smoke will not replace a newer system clipboard owner.");
  }
}

function assertPackagedSmokeTextClipboard(expectedText: string): void {
  if (clipboard.readText("clipboard") !== expectedText || !clipboard.readImage("clipboard").isEmpty()) {
    throw new Error("Packaged smoke will not replace a newer system clipboard owner.");
  }
}

function packagedSmokeClipboardMatchesFingerprint(expected: PackagedSmokeClipboardFingerprint): boolean {
  if (clipboard.readText("clipboard") !== expected.text) return false;
  const image = clipboard.readImage("clipboard");
  return !image.isEmpty()
    && createHash("sha256").update(image.toPNG()).digest("hex") === expected.imageSha256;
}

function packagedSmokeClipboardIsOwned(
  sentinel: string,
  expectedImageOutputTexts: readonly string[],
  expectedTextOnlyOutputs: readonly string[] = []
): boolean {
  return isPackagedSmokeClipboardObservationOwned(
    readPackagedSmokeClipboardObservation(),
    sentinel,
    expectedImageOutputTexts,
    expectedTextOnlyOutputs
  );
}

function readPackagedSmokeClipboardObservation(): PackagedSmokeClipboardObservation {
  const text = clipboard.readText("clipboard");
  const image = clipboard.readImage("clipboard");
  if (image.isEmpty()) return Object.freeze({ text });
  const size = image.getSize();
  const png = image.toPNG();
  if (size.width < 1 || size.height < 1 || png.byteLength <= 8
    || png.subarray(0, 8).toString("hex") !== PACKAGED_SMOKE_PNG_SIGNATURE
    || nativeImage.createFromBuffer(png).isEmpty()) return Object.freeze({ text });
  return Object.freeze({ text, imageSha256: createHash("sha256").update(png).digest("hex") });
}

function capturePackagedSmokeClipboard(): PackagedSmokeClipboardSnapshot {
  const image = clipboard.readImage("clipboard");
  const formats = Object.freeze([...new Set(clipboard.availableFormats("clipboard"))]);
  const unsupportedFormats = formats.filter((format) => !isPackagedSmokeRestorableClipboardFormat(format));
  if (unsupportedFormats.length > 0) {
    throw new Error(
      `Packaged smoke will not replace clipboard formats that cannot be restored atomically: ${unsupportedFormats.join(", ")}`
    );
  }
  const macHtml = process.platform === "darwin" && clipboard.has(PACKAGED_SMOKE_MAC_HTML_FORMAT, "clipboard")
    ? clipboard.readBuffer(PACKAGED_SMOKE_MAC_HTML_FORMAT) : undefined;
  const snapshot = Object.freeze({
    formats,
    text: clipboard.readText("clipboard"),
    html: clipboard.readHTML("clipboard"),
    ...(macHtml === undefined ? {} : { macHtml }),
    rtf: clipboard.readRTF("clipboard"),
    bookmark: Object.freeze(clipboard.readBookmark()),
    ...(image.isEmpty() ? {} : { image })
  });
  const data = packagedSmokeClipboardWriteData(snapshot);
  if (formats.length > 0 && data === undefined) {
    if (hasOnlyEmptyPackagedSmokeClipboardFormats(
      formats,
      (format) => clipboard.readBuffer(format).byteLength
    )) return Object.freeze({ ...snapshot, formats: Object.freeze([]) });
    throw new Error("Packaged smoke cannot represent the current system clipboard in one restore transaction.");
  }
  return snapshot;
}

async function restorePackagedSmokeClipboard(
  snapshot: PackagedSmokeClipboardSnapshot,
  ownsCurrentClipboard: () => boolean
): Promise<void> {
  if (!ownsCurrentClipboard()) return;
  const data = packagedSmokeClipboardWriteData(snapshot);
  if (data === undefined) clipboard.clear("clipboard");
  else clipboard.write(data, "clipboard");

  // The restore itself replaces the smoke sentinel. Verify the resulting
  // pasteboard without treating that intentional ownership change as a race.
  let mismatch: string | undefined;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    mismatch = packagedSmokeClipboardSnapshotMismatch(snapshot);
    if (mismatch === undefined) return;
    if (attempt < 2) await waitForPackagedSmokePoll();
  }
  throw new Error(`Packaged smoke restored clipboard did not match the captured snapshot (${mismatch}).`);
}

function packagedSmokeClipboardSnapshotMismatch(snapshot: PackagedSmokeClipboardSnapshot): string | undefined {
  if (clipboard.readText("clipboard") !== snapshot.text) return "text";
  if (clipboard.readHTML("clipboard") !== snapshot.html) return "HTML";
  if (process.platform === "darwin") {
    const hasNativeHtml = clipboard.has(PACKAGED_SMOKE_MAC_HTML_FORMAT, "clipboard");
    if (hasNativeHtml !== (snapshot.macHtml !== undefined)
      || (snapshot.macHtml && !clipboard.readBuffer(PACKAGED_SMOKE_MAC_HTML_FORMAT).equals(snapshot.macHtml))) return "native HTML";
  }
  if (clipboard.readRTF("clipboard") !== snapshot.rtf) return "RTF";
  if (!isDeepStrictEqual(clipboard.readBookmark(), snapshot.bookmark)) return "bookmark";
  const image = clipboard.readImage("clipboard");
  if (snapshot.image === undefined) return image.isEmpty() ? undefined : "unexpected image";
  if (image.isEmpty()) return "missing image";
  return createHash("sha256").update(image.toPNG()).digest("hex")
    === createHash("sha256").update(snapshot.image.toPNG()).digest("hex") ? undefined : "image";
}

function packagedSmokeClipboardWriteData(snapshot: PackagedSmokeClipboardSnapshot): Readonly<{
  text?: string;
  html?: string;
  rtf?: string;
  bookmark?: string;
  image?: NativeImage;
}> | undefined {
  const html = packagedSmokeClipboardHtmlForWrite(snapshot.html, process.platform, snapshot.macHtml !== undefined);
  const data = Object.freeze({
    ...(snapshot.text !== "" ? { text: snapshot.text } : snapshot.bookmark.url === "" ? {} : { text: snapshot.bookmark.url }),
    ...(html === undefined ? {} : { html }),
    ...(snapshot.rtf === "" ? {} : { rtf: snapshot.rtf }),
    ...(snapshot.bookmark.url === "" ? {} : { bookmark: snapshot.bookmark.title || snapshot.bookmark.url }),
    ...(snapshot.image === undefined ? {} : { image: snapshot.image })
  });
  return Object.keys(data).length === 0 ? undefined : data;
}

function assertPackagedSmokeTaskWindowOwner(
  window: BrowserWindow,
  owner: DesktopSessionWindowOwner
): void {
  if (window.isDestroyed() || window.webContents.isDestroyed()) {
    throw new Error("Packaged smoke Task window retired before its owner was checked.");
  }
  const mapped = sessionWindows.ownerForContents(window.webContents);
  const context = sessionWindows.contextForContents(window.webContents);
  if (sessionWindows.get(window.id) !== window || ownedSessionWindowForContents(window.webContents) !== window
    || mapped?.profileId !== owner.profileId || mapped.sessionId !== owner.sessionId
    || context?.profileId !== owner.profileId || context.sessionId !== owner.sessionId
    || !Number.isSafeInteger(context.draftSlot) || context.draftSlot < 0) {
    throw new Error("Packaged smoke Task window changed its exact main-process owner.");
  }
}

function assertPackagedSmokeTaskWindowSet(expected: ReadonlySet<BrowserWindow>): void {
  const current = [...sessionWindows.values()].filter((window) => !window.isDestroyed());
  if (current.length !== expected.size || current.some((window) => !expected.has(window))) {
    throw new Error("Packaged smoke changed an unrelated Task window instance.");
  }
}

async function readPackagedSmokeTaskDocumentIdentity(window: BrowserWindow): Promise<number> {
  const value: unknown = await waitForPackagedSmokeDeadline(
    window.webContents.mainFrame.executeJavaScript("performance.timeOrigin"), 2_000, "Task Document identity probe"
  );
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error("Packaged smoke could not identify a live Task Document.");
  }
  return value;
}

function armPackagedSmokeFailedMainDocumentRequest(): Promise<void> {
  if (!packagedSmoke || packagedSmokeFailNextMainDocumentRequest
    || resolvePackagedSmokeFailedMainDocumentRequest !== undefined) {
    throw new Error("Packaged smoke failed-Document request probe was already armed.");
  }
  packagedSmokeFailNextMainDocumentRequest = true;
  return new Promise((resolveRequest) => {
    resolvePackagedSmokeFailedMainDocumentRequest = resolveRequest;
  });
}

function disarmPackagedSmokeFailedMainDocumentRequest(): void {
  packagedSmokeFailNextMainDocumentRequest = false;
  resolvePackagedSmokeFailedMainDocumentRequest = undefined;
}

async function waitForPackagedSmokeFailedDocumentLoadStop(contents: WebContents): Promise<void> {
  const deadline = Date.now() + 5_000;
  let stableStoppedSamples = 0;
  while (Date.now() < deadline) {
    if (contents.isDestroyed()) {
      throw new Error("Packaged smoke primary Document was destroyed after its failed request.");
    }
    if (contents.isLoadingMainFrame()) {
      stableStoppedSamples = 0;
    } else {
      stableStoppedSamples += 1;
      // The protocol handler has already returned its no-content response. Two
      // separate main-loop observations with no active main-frame load prove
      // the provisional load settled without relying on Electron's optional
      // did-fail-provisional-load delivery.
      if (stableStoppedSamples >= 2) return;
    }
    await waitForPackagedSmokePoll();
  }
  throw new Error("Packaged smoke failed primary Document load did not stop.");
}

async function verifyPackagedSmokeCancelledMainNavigation(
  owner: BrowserWindow,
  documentOccurrence: string
): Promise<void> {
  const contents = owner.webContents;
  const attention = requireDesktopAttentionBadgeController();
  const attentionBaseline = attention.count;
  const attentionKey = Object.freeze({
    ownerId: "packaged-smoke-cancelled-navigation",
    sessionId: "surviving-primary-document"
  });
  await contents.executeJavaScript(
    `window.jokoDesktop.attention.mark(${JSON.stringify(attentionKey)})`,
    true
  );
  if (attention.count !== attentionBaseline + 1) {
    throw new Error("Packaged smoke could not establish attention owned by the primary Document.");
  }
  let resolveNavigationPrevented: (() => void) | undefined;
  const prevented = new Promise<void>((resolvePromise) => {
    resolveNavigationPrevented = resolvePromise;
  });
  const observePrevented = (): void => resolveNavigationPrevented?.();
  contents.once("will-prevent-unload", observePrevented);
  await contents.executeJavaScript([
    "(() => {",
    "  const key = '__jokoPackagedSmokeBeforeUnload';",
    "  const previous = globalThis[key];",
    "  if (typeof previous === 'function') window.removeEventListener('beforeunload', previous);",
    "  const handler = (event) => { event.preventDefault(); event.returnValue = ''; };",
    "  Object.defineProperty(globalThis, key, { value: handler, configurable: true });",
    "  window.addEventListener('beforeunload', handler);",
    "  return true;",
    "})()"
  ].join("\n"), true);
  try {
    const reload = contents.executeJavaScript("window.location.reload(); true", true);
    await waitForPackagedSmokeDeadline(prevented, 5_000, "cancelled primary navigation");
    await waitForPackagedSmokeDeadline(reload, 5_000, "cancelled primary navigation script").catch(() => undefined);
    await waitForPackagedSmokePoll();
    if (owner.isDestroyed() || contents.isDestroyed() || contents.isLoadingMainFrame()
      || currentMainWindowDocumentOccurrence() !== documentOccurrence
      || attention.count !== attentionBaseline + 1) {
      throw new Error("Packaged smoke cancelled navigation retired the surviving primary Document.");
    }
    recordPackagedSmokeProgress("system_handoff_cancelled_navigation_preserved");

    await contents.executeJavaScript([
      "(() => {",
      "  const key = '__jokoPackagedSmokeBeforeUnload';",
      "  const handler = globalThis[key];",
      "  if (typeof handler === 'function') window.removeEventListener('beforeunload', handler);",
      "  delete globalThis[key];",
      "})()"
    ].join("\n"), true);

    const originalUrl = contents.getURL();
    const failedDocumentRequestInjected = armPackagedSmokeFailedMainDocumentRequest();
    try {
      // A request-local, smoke-only POST cannot reuse the existing GET
      // Document from Chromium's custom-scheme cache. The exact method and
      // sentinel header are both required by the protocol handler, so no
      // unrelated request can consume this one-shot failure authority.
      const failedLoad = contents.loadURL(originalUrl, {
        extraHeaders: `${PACKAGED_SMOKE_FAILED_DOCUMENT_HEADER}: 1\nContent-Type: application/octet-stream\n`,
        postData: [{ type: "rawData", bytes: Buffer.from([0]) }]
      }).then(() => false, () => true);
      await waitForPackagedSmokeDeadline(
        failedDocumentRequestInjected,
        5_000,
        "failed primary Document request injection"
      );
      const loadRejected = await waitForPackagedSmokeDeadline(
        failedLoad,
        5_000,
        "failed primary Document load rejection"
      );
      await waitForPackagedSmokeFailedDocumentLoadStop(contents);
      recordPackagedSmokeProgress("system_handoff_failed_document_load_stopped");
      if (!loadRejected || owner.isDestroyed() || contents.isDestroyed() || contents.getURL() !== originalUrl
        || currentMainWindowDocumentOccurrence() !== documentOccurrence
        || attention.count !== attentionBaseline + 1) {
        throw new Error("Packaged smoke failed navigation retired the surviving primary Document.");
      }
    } finally {
      disarmPackagedSmokeFailedMainDocumentRequest();
    }
    recordPackagedSmokeProgress("system_handoff_failed_navigation_preserved");
  } finally {
    contents.removeListener("will-prevent-unload", observePrevented);
    if (!owner.isDestroyed() && !contents.isDestroyed()) {
      await contents.executeJavaScript(
        `window.jokoDesktop.attention.clear(${JSON.stringify(attentionKey)})`,
        true
      ).catch(() => undefined);
      await contents.executeJavaScript([
        "(() => {",
        "  const key = '__jokoPackagedSmokeBeforeUnload';",
        "  const handler = globalThis[key];",
        "  if (typeof handler === 'function') window.removeEventListener('beforeunload', handler);",
        "  delete globalThis[key];",
        "})()"
      ].join("\n"), true).catch(() => undefined);
    }
  }
  if (attention.count !== attentionBaseline) {
    throw new Error("Packaged smoke cancelled navigation did not preserve exact attention ownership.");
  }
}

async function verifyPackagedSmokeSystemHandoff(
  owner: BrowserWindow,
  taskWindow: BrowserWindow,
  taskOwner: DesktopSessionWindowOwner
): Promise<void> {
  if (owner.isDestroyed() || owner.webContents.isDestroyed() || mainWindow !== owner) {
    throw new Error("Packaged smoke system handoff lost the primary application window.");
  }
  const documentOccurrence = currentMainWindowDocumentOccurrence();
  if (documentOccurrence === undefined) {
    throw new Error("Packaged smoke system handoff has no current primary Document occurrence.");
  }
  if (desktopRegionCapture !== undefined) {
    const captureOwner = desktopRegionCaptureOwner;
    if (captureOwner?.documentOccurrence !== documentOccurrence) {
      throw new Error("Packaged smoke screen capture was not configured by the current primary Document.");
    }
    const configured = await owner.webContents.executeJavaScript(
      `window.jokoDesktop.regionCapture.configure(${JSON.stringify(captureOwner.owner)}, null)`, true
    );
    if (configured !== true || currentMainWindowDocumentOccurrence() !== documentOccurrence) {
      throw new Error("Packaged smoke screen capture configuration replaced its primary Document.");
    }
    recordPackagedSmokeProgress("region_capture_primary_document_preserved");
  }

  await verifyPackagedSmokeCancelledMainNavigation(owner, documentOccurrence);

  recordPackagedSmokeProgress("system_handoff_second_instance_ready");
  const secondInstanceIntent = await waitForPackagedSmokeSecondInstanceIntent();
  if (secondInstanceIntent.kind !== "settings" || secondInstanceIntent.section !== "providers") {
    throw new Error("Packaged smoke second-instance handoff delivered an unexpected intent.");
  }
  const secondInstanceDeadline = Date.now() + 10_000;
  let secondInstanceHash = "";
  while (Date.now() < secondInstanceDeadline && !owner.isDestroyed()) {
    secondInstanceHash = await owner.webContents.executeJavaScript("window.location.hash", true) as unknown as string;
    if (secondInstanceHash === "#/settings/providers"
      && currentMainWindowDocumentOccurrence() === documentOccurrence
      && packagedSmokeSecondInstanceAcknowledged) break;
    await waitForPackagedSmokePoll();
  }
  if (owner.isDestroyed() || secondInstanceHash !== "#/settings/providers"
    || currentMainWindowDocumentOccurrence() !== documentOccurrence
    || !packagedSmokeSecondInstanceAcknowledged) {
    throw new Error(`Packaged smoke second-instance handoff was not acknowledged exactly (${secondInstanceHash}).`);
  }
  recordPackagedSmokeProgress("system_handoff_second_instance_acknowledged");

  await owner.webContents.executeJavaScript("window.location.hash = '#/settings/about'", true);
  const deepLink = buildDesktopSessionDeepLink({
    profileId: taskOwner.profileId,
    sessionId: taskOwner.sessionId
  });
  const expectedHash = `#/tasks/${encodeURIComponent(taskOwner.sessionId)}?${new URLSearchParams({
    profile: taskOwner.profileId
  }).toString()}`;
  owner.hide();
  if (owner.isVisible()) throw new Error("Packaged smoke could not hide the primary window before a public handoff.");
  if (!handleDesktopDeepLinkUrl(deepLink)) {
    throw new Error("Packaged smoke public Task deep link was rejected.");
  }
  const navigationDeadline = Date.now() + 10_000;
  let currentHash = "";
  while (Date.now() < navigationDeadline && !owner.isDestroyed()) {
    currentHash = await owner.webContents.executeJavaScript("window.location.hash", true) as unknown as string;
    if (owner.isVisible() && !owner.isMinimized() && owner.isFocused()
      && currentHash === expectedHash
      && currentMainWindowDocumentOccurrence() === documentOccurrence
      && desktopDeepLinkDelivery.takeAfterRendererReady(documentOccurrence) === undefined) break;
    await waitForPackagedSmokePoll();
  }
  if (owner.isDestroyed() || !owner.isVisible() || owner.isMinimized() || !owner.isFocused()
    || currentHash !== expectedHash || currentMainWindowDocumentOccurrence() !== documentOccurrence
    || desktopDeepLinkDelivery.takeAfterRendererReady(documentOccurrence) !== undefined) {
    throw new Error(`Packaged smoke public Task handoff did not reveal, route, and acknowledge exactly (${currentHash}).`);
  }
  recordPackagedSmokeProgress("system_handoff_deep_link_acknowledged");

  const attention = requireDesktopAttentionBadgeController();
  const attentionBaseline = attention.count;
  packagedSmokeTrayVerificationActive = true;
  try {
    const primaryResult = await owner.webContents.executeJavaScript([
      "(async () => {",
      "  const desktop = window.jokoDesktop;",
      "  if (!desktop) throw new Error('Primary Desktop bridge is unavailable.');",
      "  const canvas = document.createElement('canvas');",
      "  canvas.width = 256; canvas.height = 256;",
      "  const context = canvas.getContext('2d');",
      "  if (!context) throw new Error('Tray smoke canvas is unavailable.');",
      "  context.fillStyle = '#171717'; context.fillRect(0, 0, 256, 256);",
      "  context.fillStyle = '#ff9800'; context.fillRect(48, 48, 160, 160);",
      "  await desktop.setTrayIcon(canvas.toDataURL('image/png'));",
      `  const key = ${JSON.stringify({ ownerId: "packaged-smoke-system-handoff", sessionId: taskOwner.sessionId })};`,
      "  await desktop.attention.mark(key);",
      `  await desktop.notify(${JSON.stringify({
        title: "Packaged handoff foreground fence",
        body: "This notification must remain suppressed while Joko is foreground.",
        navigation: { kind: "session", profileId: taskOwner.profileId, sessionId: taskOwner.sessionId }
      })});`,
      "  return true;",
      "})()"
    ].join("\n"), true) as unknown;
    if (primaryResult !== true) throw new Error("Packaged smoke primary system bridge returned an invalid result.");
    const initialization = trayInitialization;
    if (initialization !== undefined) await initialization;
  } finally {
    packagedSmokeTrayVerificationActive = false;
  }
  if (tray === undefined || tray.isDestroyed() || runtimeTrayIcon === undefined || runtimeTrayIcon.isEmpty()
    || trayContextMenu === undefined) {
    throw new Error("Packaged smoke did not create the native Tray and its retained menu.");
  }
  if (attention.count !== attentionBaseline + 1 || desktopNotifications.size !== 0) {
    throw new Error("Packaged smoke foreground attention or notification projection escaped its fence.");
  }
  await owner.webContents.executeJavaScript([
    "window.jokoDesktop.attention.clear(",
    `  ${JSON.stringify({ ownerId: "packaged-smoke-system-handoff", sessionId: taskOwner.sessionId })}`,
    ")"
  ].join("\n"), true);
  if (attention.count !== attentionBaseline) {
    throw new Error("Packaged smoke did not clear the exact primary attention key.");
  }
  if (process.platform === "darwin") {
    const dock = app.dock;
    if (!dock || !desktopDockIcon || !desktopAppPresence) throw new Error("The packaged Dock icon owner is missing.");
    for (const [choice, artwork] of [["portrait", /^avatar-(light|dark)\.svg$/u], ["default", /^icon-light\.svg$/u]] as const) {
      const confirmed: unknown = await owner.webContents.executeJavaScript(`(async () => {
        const { wallpaper, capabilities } = window.jokoDesktop;
        if (!capabilities.includes("appearance.dockIcon")) throw new Error("Missing packaged Dock capability.");
        const before = await wallpaper.get();
        const saved = await wallpaper.set({ expectedRevision: before.revision, appIcon: ${JSON.stringify(choice)} });
        return saved.revision === before.revision + 1 && saved.appIcon === ${JSON.stringify(choice)}
          && (await wallpaper.get()).appIcon === saved.appIcon;
      })()`, true);
      if (confirmed !== true) throw new Error("The packaged Dock choice was not persisted.");
      const deadline = Date.now() + 10_000;
      while (!artwork.test(desktopDockIcon.appliedArtwork ?? "") && Date.now() < deadline) await waitForPackagedSmokePoll();
      if (!artwork.test(desktopDockIcon.appliedArtwork ?? "")) throw new Error("The native Dock icon was not installed.");
      if (choice === "portrait") {
        const installed = desktopDockIcon.installedRevision;
        dock.hide();
        while (dock.isVisible() && Date.now() < deadline) await waitForPackagedSmokePoll();
        if (dock.isVisible()) throw new Error("The packaged Dock did not hide.");
        await desktopAppPresence.restore();
        while (desktopDockIcon.installedRevision === installed && Date.now() < deadline) await waitForPackagedSmokePoll();
        if (!dock.isVisible() || desktopDockIcon.installedRevision <= installed || !artwork.test(desktopDockIcon.appliedArtwork ?? "")) {
          throw new Error("The original Dock artwork did not return after showing the packaged application.");
        }
        recordPackagedSmokeProgress("system_handoff_dock_restored");
      }
    }
    recordPackagedSmokeProgress("system_handoff_dock_icons_verified");
  }
  recordPackagedSmokeProgress("system_handoff_primary_surfaces_verified");

  await assertPackagedSmokeSystemHandoffOwnerFence(taskWindow, taskOwner);
  recordPackagedSmokeProgress("system_handoff_auxiliary_owner_fenced");

  owner.hide();
  const nativeTray = tray as unknown as { emit(event: string, ...args: unknown[]): boolean };
  if (process.platform === "win32" || process.platform === "linux") {
    const monitor = desktopMenuBar;
    if (!monitor?.state().available || !monitor.state().enabled || !quotaTray?.enabled) {
      throw new Error("The packaged tray monitor was unavailable with default settings.");
    }
    if (process.platform === "linux") nativeTray.emit("click");
    else nativeTray.emit("mouse-enter", {}, screen.getCursorScreenPoint());
    const url = new URL("./quota-tray.html", DESKTOP_APP_ENTRY_URL).href;
    const deadline = Date.now() + 10_000;
    let panel: BrowserWindow | undefined;
    while (Date.now() < deadline) {
      const candidate = BrowserWindow.getAllWindows().find(win => !win.isDestroyed()
        && win.isVisible() && win.webContents.getURL() === url);
      if (candidate && await candidate.webContents.executeJavaScript(
        "document.querySelectorAll('nav button').length === 4 && !!window.jokoQuotaTray && !window.jokoDesktop", true
      )) { panel = candidate; break; }
      await waitForPackagedSmokePoll();
    }
    if (!panel) throw new Error("The packaged tray monitor did not show its four tabs on the isolated panel bridge.");
    if (owner.isVisible()) throw new Error("Opening the packaged tray monitor revealed the primary window.");
    if (process.platform === "win32" && panel.isFocused()) throw new Error("The packaged tray monitor stole focus on hover.");
    if (panel.webContents.session === owner.webContents.session || isTrustedApplicationContents(panel.webContents)) {
      throw new Error("The packaged tray monitor acquired primary session or application privileges.");
    }
    if (documentOccurrence !== currentMainWindowDocumentOccurrence()) throw new Error("The packaged tray monitor changed document owner.");
    const presented = await panel.webContents.executeJavaScript(`
      (async () => {
        const plans = document.querySelectorAll('nav button')[3];
        plans.click();
        await new Promise(resolve => requestAnimationFrame(resolve));
        return plans.getAttribute('aria-pressed') === 'true' && document.documentElement.scrollWidth <= innerWidth
          && document.documentElement.scrollHeight <= innerHeight && !!document.querySelector('.scroll .row, .scroll .empty');
      })()
    `, true);
    if (!presented) throw new Error("The packaged tray monitor did not present its Plans tab within the display.");
    await panel.webContents.executeJavaScript("document.querySelector('.brand').click()", true);
    await assertPackagedTrayReopened(owner);
    if (panel.isVisible()) throw new Error("The packaged tray monitor did not dismiss on return to the primary window.");
    recordPackagedSmokeProgress("system_handoff_quota_tray_verified");
    if (process.platform === "linux") await monitor.setEnabled(false);
    owner.hide();
  }
  nativeTray.emit("click");
  await assertPackagedTrayReopened(owner);
  if (process.platform === "linux") await desktopMenuBar!.setEnabled(true);
  recordPackagedSmokeProgress("system_handoff_tray_reopened");
}

async function assertPackagedTrayReopened(owner: BrowserWindow): Promise<void> {
  const trayDeadline = Date.now() + 5_000;
  while (Date.now() < trayDeadline && !owner.isDestroyed()
    && (!owner.isVisible() || owner.isMinimized() || !owner.isFocused())) {
    await waitForPackagedSmokePoll();
  }
  if (owner.isDestroyed() || !owner.isVisible() || owner.isMinimized() || !owner.isFocused()) {
    throw new Error("Packaged smoke Tray reopen did not explicitly activate the primary window.");
  }
}

async function assertPackagedSmokeSystemHandoffOwnerFence(
  window: BrowserWindow,
  owner: DesktopSessionWindowOwner
): Promise<void> {
  const result = await window.webContents.executeJavaScript([
    "(async () => {",
    "  const desktop = window.jokoDesktop;",
    "  if (!desktop) throw new Error('Task-window Desktop bridge is unavailable.');",
    "  const canvas = document.createElement('canvas');",
    "  canvas.width = 256; canvas.height = 256;",
    "  const key = { ownerId: 'packaged-smoke-forbidden-owner', sessionId: " + JSON.stringify(owner.sessionId) + " };",
    "  const attempts = [",
    "    desktop.setTrayIcon(canvas.toDataURL('image/png')) ,",
    "    desktop.notify({ title: 'Forbidden', body: 'Forbidden auxiliary notification.' }),",
    "    desktop.attention.mark(key),",
    "    desktop.attention.clear(key),",
    "    desktop.deepLinks.takePending()",
    "  ];",
    "  return Promise.all(attempts.map((attempt) => attempt.then(() => false, () => true)));",
    "})()"
  ].join("\n"), true) as unknown;
  if (!Array.isArray(result) || result.length !== 5 || result.some((blocked) => blocked !== true)) {
    throw new Error("Packaged smoke auxiliary Task document reached a primary system surface.");
  }
}

async function assertPackagedSmokeTaskWindowProfileFence(
  window: BrowserWindow,
  owner: DesktopSessionWindowOwner
): Promise<void> {
  const forbiddenProfileId = owner.profileId === "packaged-smoke-other-profile"
    ? "packaged-smoke-other-profile-2"
    : "packaged-smoke-other-profile";
  const value = await window.webContents.executeJavaScript([
    "(async () => {",
    "  const bridge = window.jokoDesktop?.sessionWindows;",
    "  if (!bridge) throw new Error('Task-window preload bridge is unavailable.');",
    `  const forbiddenProfileId = ${JSON.stringify(forbiddenProfileId)};`,
    `  const sessionId = ${JSON.stringify(owner.sessionId)};`,
    "  const openBlocked = await bridge.open({ profileId: forbiddenProfileId, sessionId }).then(() => false, () => true);",
    "  const gestureId = 'smoke_profile_fence_0004';",
    "  let dragBlocked = false;",
    "  let dragStarted = false;",
    "  try {",
    "    dragStarted = await bridge.beginDragPreview({",
    "      gestureId, profileId: forbiddenProfileId, sessionId,",
    "      label: 'Forbidden profile task', hint: 'Must remain bound',",
    "      palette: { surface: '#ffffff', border: '#d8d8d8', text: '#0d0d0d', muted: '#5f5f5f', accent: '#ff9800' }",
    "    });",
    "    if (dragStarted) await bridge.endDragPreview(gestureId);",
    "  } catch {",
    "    dragBlocked = true;",
    "  }",
    "  return { openBlocked, dragBlocked, dragStarted };",
    "})()"
  ].join("\n"), true) as unknown;
  if (typeof value !== "object" || value === null || Array.isArray(value)
    || (value as Record<string, unknown>)["openBlocked"] !== true
    || (value as Record<string, unknown>)["dragBlocked"] !== true
    || (value as Record<string, unknown>)["dragStarted"] !== false) {
    throw new Error("Packaged smoke Task window escaped its bound profile.");
  }
}

async function closePackagedSmokeTaskWindow(
  window: BrowserWindow,
  owner: DesktopSessionWindowOwner
): Promise<void> {
  assertPackagedSmokeTaskWindowOwner(window, owner);
  const windowId = window.id;
  const peers = new Set([...sessionWindows.values()].filter((candidate) => candidate !== window && !candidate.isDestroyed()));
  const contents = window.webContents;
  const closeDeadline = Date.now() + 10_000;
  let nativeClosed = window.isDestroyed();
  let observeClosed!: () => void;
  const closed = nativeClosed ? Promise.resolve() : new Promise<void>((resolveClosed) => {
    observeClosed = () => {
      nativeClosed = true;
      recordPackagedSmokeProgress("task_window_close_native_closed");
      resolveClosed();
    };
    window.once("closed", observeClosed);
  });
  contents.once("destroyed", () => recordPackagedSmokeProgress("task_window_close_contents_destroyed"));
  const requested = Promise.resolve().then(() => {
    if (nativeClosed) return;
    recordPackagedSmokeProgress("task_window_close_request_started");
    return contents.executeJavaScript("window.jokoDesktop.window.close()", true);
  }).then(
    () => { recordPackagedSmokeProgress("task_window_close_request_settled"); },
    (error: unknown) => {
      recordPackagedSmokeProgress("task_window_close_request_failed");
      if (!nativeClosed && !window.isDestroyed()) throw error;
    }
  );
  try {
    // The close IPC destroys its own Realm, so its JavaScript promise need
    // not settle. The original native window's closed receipt is authoritative.
    await waitForPackagedSmokeDeadline(
      Promise.race([closed, requested.then(() => closed)]),
      Math.max(1, closeDeadline - Date.now()), "Task window native close"
    );
  } finally {
    if (!nativeClosed) window.removeListener("closed", observeClosed);
  }
  while (Date.now() < closeDeadline && (sessionWindows.has(windowId)
    || sessionWindows.hasContents(contents) || sessionWindows.contextForContents(contents) !== undefined
    || nativeTaskStatusVisibleSessionsByContents.has(contents))) {
    await waitForPackagedSmokePoll();
  }
  if (sessionWindows.has(windowId)
    || sessionWindows.hasContents(contents)
    || sessionWindows.contextForContents(contents) !== undefined
    || nativeTaskStatusVisibleSessionsByContents.has(contents)) {
    throw new Error("Packaged smoke Task-window retirement left owned or visible state behind.");
  }
  assertPackagedSmokeTaskWindowSet(peers);
}

async function waitForPackagedSmokeDeadline<T>(
  operation: Promise<T>,
  timeoutMs: number,
  label: string
): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error(`${label} timed out.`)), timeoutMs);
      })
    ]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

async function preparePackagedSmokeTaskOwner(
  owner: BrowserWindow,
  task: PackagedSmokeTask
): Promise<boolean> {
  const value = await owner.webContents.executeJavaScript([
    "(async () => {",
    `  const sessionId = ${JSON.stringify(task.sessionId)};`,
    `  const displayName = ${JSON.stringify(task.displayName)};`,
    "  const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));",
    "  const taskPane = () => {",
    "    const timeline = [...document.querySelectorAll('[data-timeline-session-id]')].find((element) =>",
    "      element.getAttribute('data-timeline-session-id') === sessionId);",
    "    const pane = timeline?.closest('.session-pane');",
    "    return pane instanceof HTMLElement && pane.getAttribute('aria-label') === displayName ? pane : undefined;",
    "  };",
    "  const taskHash = `#/tasks/${encodeURIComponent(sessionId)}`;",
    "  location.hash = taskHash;",
    "  const deadline = Date.now() + 20_000;",
    "  while (taskPane() === undefined && Date.now() < deadline) {",
    "    // The service accepts the Task before the owner's event stream must",
    "    // project it. App routing correctly rejects an identity absent from",
    "    // its current snapshot, so retry the requested route until that same",
    "    // owner has observed the durable Task.",
    "    if (location.hash !== taskHash) location.hash = taskHash;",
    "    await sleep(100);",
    "  }",
    "  const mainTaskReady = Boolean(document.querySelector('.app')) &&",
    "    !document.querySelector('.connection-screen') && taskPane() !== undefined;",
    "  if (!mainTaskReady || typeof window.jokoDesktop?.sessionWindows?.open !== 'function' ||",
    "    typeof window.jokoDesktop?.sessionWindows?.beginDragPreview !== 'function' ||",
    "    typeof window.jokoDesktop?.sessionWindows?.endDragPreview !== 'function' ||",
    "    typeof window.jokoDesktop?.sessionWindows?.openIfDroppedOutside !== 'function') {",
    "    const diagnostic = {",
    "      hash: location.hash,",
    "      app: Boolean(document.querySelector('.app')),",
    "      connectionScreen: Boolean(document.querySelector('.connection-screen')),",
    "      timelineSessionIds: [...document.querySelectorAll('[data-timeline-session-id]')]",
    "        .map((element) => element.getAttribute('data-timeline-session-id')),",
    "      paneLabels: [...document.querySelectorAll('.session-pane')]",
    "        .map((element) => element.getAttribute('aria-label')),",
    "      alerts: [...document.querySelectorAll('[role=\"alert\"]')]",
    "        .map((element) => element.textContent?.trim().slice(0, 160) ?? '').filter(Boolean).slice(0, 4)",
    "    };",
    "    throw new Error(`The owner product UI did not observe the durable Task: ${JSON.stringify(diagnostic)}`);",
    "  }",
    "  return mainTaskReady;",
    "})()"
  ].join("\n"), true) as unknown;
  if (typeof value !== "boolean") {
    throw new Error("Packaged smoke Task owner preparation returned an invalid result.");
  }
  return value;
}

async function verifyPackagedSmokeTaskWindowDrag(
  owner: BrowserWindow,
  task: PackagedSmokeTask,
  profileId: string,
  serverId: string
): Promise<BrowserWindow> {
  const taskOwner = { profileId, sessionId: task.sessionId } as const;
  const initialWindows = new Set([...sessionWindows.values()].filter((window) => !window.isDestroyed()));
  if ([...initialWindows].some((window) => {
    const candidate = sessionWindows.ownerForContents(window.webContents);
    return candidate?.profileId === profileId && candidate.sessionId === task.sessionId;
  })) {
    throw new Error("Packaged smoke Task window existed before the drag gesture.");
  }
  const cancelled = await runPackagedSmokeConversationDragGesture(owner, taskOwner, "smoke_cancel_0001", true);
  if (!cancelled.started || !cancelled.ended || cancelled.opened || cancelled.replayedOpened) {
    throw new Error("Packaged smoke cancelled drag retained a preview or opened a Task window.");
  }
  assertPackagedSmokeTaskWindowSet(initialWindows);
  recordPackagedSmokeProgress("task_drag_cancelled");

  const savedWindows = [...new Set([
    ...applicationWindows(),
    ...(inspectorWindow === undefined || inspectorWindow.isDestroyed() ? [] : [inspectorWindow])
  ])].map((window) => ({ window, visible: window.isVisible(), bounds: window.getBounds() }));
  const originalCursor = screen.getCursorScreenPoint();
  let cursorMoved = false;
  let dragFailure: unknown;
  try {
    const display = screen.getDisplayNearestPoint(originalCursor);
    const requestedBounds = process.platform === "darwin" ? display.workArea : display.bounds;
    owner.setBounds(requestedBounds, false);
    owner.showInactive();
    process.stdout.write(`JOKO_DESKTOP_SMOKE_DRAG_GEOMETRY ${JSON.stringify({ phase: "preparation",
      cursor: screen.getCursorScreenPoint(), originalCursor, requestedBounds, realizedBounds: owner.getBounds(),
      workArea: display.workArea, visible: owner.isVisible(), minimized: owner.isMinimized() })}\n`);
    // macOS clamps ordinary windows below its menu bar. A pointer in that bar
    // cannot be enclosed by requesting the complete display rectangle.
    if (process.platform === "darwin" && owner.isVisible() && !owner.isMinimized()
      && !pointIsInsideRectangle(screen.getCursorScreenPoint(), owner.getBounds())) {
      const bounds = owner.getBounds();
      const left = Math.max(bounds.x, display.workArea.x);
      const top = Math.max(bounds.y, display.workArea.y);
      const right = Math.min(bounds.x + bounds.width, display.workArea.x + display.workArea.width);
      const bottom = Math.min(bounds.y + bounds.height, display.workArea.y + display.workArea.height);
      const point = { x: Math.floor((left + right) / 2), y: Math.floor((top + bottom) / 2) };
      if (right <= left || bottom <= top || !pointIsInsideRectangle(point, bounds)
        || !pointIsInsideRectangle(point, display.workArea)) {
        throw new Error(`Packaged smoke has no owned cursor target: ${JSON.stringify({ bounds, workArea: display.workArea })}.`);
      }
      cursorMoved = true;
      await movePackagedSmokeMacCursor(point);
    }
    const cursor = screen.getCursorScreenPoint();
    const observation = { cursor, originalCursor, requestedBounds, realizedBounds: owner.getBounds(),
      workArea: display.workArea, visible: owner.isVisible(), minimized: owner.isMinimized(), cursorMoved };
    process.stdout.write(`JOKO_DESKTOP_SMOKE_DRAG_GEOMETRY ${JSON.stringify(observation)}\n`);
    if (!observation.visible || observation.minimized || !pointIsInsideRectangle(cursor, observation.realizedBounds)) {
      throw new Error(`Packaged smoke could not place a visible owner around the system cursor: ${JSON.stringify(observation)}.`);
    }
    const inside = await runPackagedSmokeConversationDragGesture(owner, taskOwner, "smoke_inside_0002", false);
    if (!inside.started || inside.ended || inside.opened || inside.replayedOpened) {
      throw new Error("Packaged smoke inside-window drag opened a Task window.");
    }
    assertPackagedSmokeTaskWindowSet(initialWindows);
    recordPackagedSmokeProgress("task_drag_inside_rejected");

    for (const entry of savedWindows) {
      if (!entry.window.isDestroyed()) entry.window.hide();
    }
    if (visibleSessionDragTargetBounds().length !== 0) {
      throw new Error("Packaged smoke could not establish an outside-all-application-windows release.");
    }
    await verifyPackagedSmokePartnerWindowDrag(owner, { kind: "group", profileId, serverId, conversationId: "packaged-smoke-unavailable-group" });
    const outside = await runPackagedSmokeConversationDragGesture(owner, taskOwner, "smoke_outside_0003", false);
    if (!outside.started || outside.ended || !outside.opened || outside.replayedOpened) {
      throw new Error("Packaged smoke outside-window drag did not open exactly once.");
    }
    const created = [...sessionWindows.values()].filter((window) => !window.isDestroyed() && !initialWindows.has(window));
    const taskWindow = created[0];
    if (created.length !== 1 || taskWindow === undefined || taskWindow.isDestroyed()) {
      throw new Error("Packaged smoke outside-window drag lost the opened Task window.");
    }
    assertPackagedSmokeTaskWindowOwner(taskWindow, taskOwner);
    await waitForPackagedSmokeTaskPresentation(taskWindow, task, taskOwner);
    assertPackagedSmokeTaskWindowSet(new Set([...initialWindows, taskWindow]));
    const workArea = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    const bounds = taskWindow.getBounds();
    if (!pointIsInsideRectangle({ x: bounds.x, y: bounds.y }, workArea)
      || !pointIsInsideRectangle({ x: bounds.x + bounds.width - 1, y: bounds.y + bounds.height - 1 }, workArea)) {
      throw new Error(
        `Packaged smoke outside-window drag placed the Task window outside its work area: ${JSON.stringify({ bounds, workArea })}.`
      );
    }
    recordPackagedSmokeProgress("task_drag_outside_opened");
    return taskWindow;
  } catch (error: unknown) {
    dragFailure = error;
    throw error;
  } finally {
    for (const entry of savedWindows) {
      if (entry.window.isDestroyed()) continue;
      entry.window.setBounds(entry.bounds, false);
      if (entry.visible) entry.window.showInactive();
      else entry.window.hide();
    }
    if (cursorMoved) {
      try {
        await movePackagedSmokeMacCursor(originalCursor);
        const restored = screen.getCursorScreenPoint();
        if (restored.x !== originalCursor.x || restored.y !== originalCursor.y) {
          throw new Error(`Packaged smoke cursor restoration did not settle: ${JSON.stringify({ originalCursor, restored })}.`);
        }
      } catch (error: unknown) {
        if (dragFailure === undefined) throw error;
        process.stderr.write("JOKO_DESKTOP_SMOKE_CURSOR_RESTORE_FAILED\n");
      }
    }
  }
}

async function movePackagedSmokeMacCursor(point: { readonly x: number; readonly y: number }): Promise<void> {
  if (!packagedSmoke || process.platform !== "darwin" || !Number.isSafeInteger(point.x) || !Number.isSafeInteger(point.y)) {
    throw new Error("Packaged smoke cursor preparation requires an exact macOS screen point.");
  }
  // CoreGraphics changes the actual global cursor without posting an input
  // event. The caller still samples Electron's real cursor and runs every
  // production drag/drop ownership check.
  const source = [
    "import CoreGraphics",
    "import Darwin",
    `if CGWarpMouseCursorPosition(CGPoint(x: ${point.x}, y: ${point.y})) != .success { exit(1) }`
  ].join("\n");
  await new Promise<void>((resolveMove, rejectMove) => {
    execFile("/usr/bin/swift", ["-e", source], {
      timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 8 * 1024, windowsHide: true
    }, (error) => {
      if (error === null) resolveMove();
      else rejectMove(new Error(`Packaged smoke could not move the actual macOS system cursor: ${JSON.stringify({
        code: error.code, signal: error.signal, killed: error.killed
      })}.`));
    });
  });
}

async function verifyPackagedSmokePartnerWindowDrag(source: BrowserWindow, partnerWindow: DesktopPartnerWindowOwner): Promise<void> {
  const initial = partnerWindows.size;
  const target = { partnerWindow };
  const first = await runPackagedSmokeConversationDragGesture(source, target, "smoke_partner_drop_0001", false);
  const window = [...partnerWindows.values()].find(entry => entry.owner.conversationId === partnerWindow.conversationId)?.window;
  if (!first.started || !first.opened || first.replayedOpened || partnerWindows.size !== initial + 1 || window === undefined) {
    throw new Error("Packaged Partner drop did not open exactly one conversation window.");
  }
  try {
    await waitForPackagedSmokeInspectorCondition(() => !window.isDestroyed()
      && isAllowedPartnerWindowNavigation(window.webContents.getURL(), partnerWindow, navigationPolicy)
      && !window.webContents.isLoadingMainFrame(), "Partner window entry");
    const receipt = await window.webContents.executeJavaScript("(async () => { const bridge = window.jokoDesktop.sessionWindows; return { owner: await bridge.getPartnerOwner(), taskOwner: await bridge.getOwner().catch(() => null) }; })()", true) as {
      owner?: unknown; taskOwner?: unknown;
    };
    if (!isDesktopPartnerWindowOwner(receipt.owner) || JSON.stringify(receipt.owner) !== JSON.stringify(partnerWindow) || receipt.taskOwner !== null) {
      throw new Error("Packaged Partner window resolved a different owner or exposed a Task draft slot.");
    }
    window.hide();
    const repeated = await runPackagedSmokeConversationDragGesture(source, target, "smoke_partner_drop_0002", false);
    if (!repeated.opened || partnerWindows.size !== initial + 1 || partnerWindows.get(window.webContents)?.window !== window) {
      throw new Error("Packaged Partner drop did not reuse the exact conversation window.");
    }
    recordPackagedSmokeProgress("partner_drag_owner_reused");
    window.hide();
    const opened = await source.webContents.executeJavaScript(
      `window.jokoDesktop.sessionWindows.openPartner(${JSON.stringify(partnerWindow)}).then(value => value.opened)`, true
    );
    if (opened !== true || partnerWindows.size !== initial + 1 || partnerWindows.get(window.webContents)?.window !== window) {
      throw new Error("Packaged Partner activation did not reuse the original conversation window.");
    }
    await waitForPackagedSmokeInspectorCondition(() => window.isVisible(), "Partner direct activation");
    const refused = await window.webContents.executeJavaScript(
      `window.jokoDesktop.sessionWindows.openPartner(${JSON.stringify({ ...partnerWindow, serverId: partnerWindow.serverId + "-other" })}).then(() => false, () => true)`, true
    );
    if (refused !== true || partnerWindows.size !== initial + 1) throw new Error("Packaged Partner activation crossed its bound node.");
    recordPackagedSmokeProgress("partner_activation_owner_reused");
  } finally {
    if (!window.isDestroyed()) window.destroy();
  }
}

async function runPackagedSmokeConversationDragGesture(
  owner: BrowserWindow,
  target: DesktopConversationDragTarget,
  gestureId: string,
  cancel: boolean
): Promise<{
  readonly started: boolean;
  readonly ended: boolean;
  readonly opened: boolean;
  readonly replayedOpened: boolean;
}> {
  const value = await owner.webContents.executeJavaScript([
    "(async () => {",
    `  const target = ${JSON.stringify(target)};`,
    `  const gestureId = ${JSON.stringify(gestureId)};`,
    `  const cancel = ${JSON.stringify(cancel)};`,
    "  const bridge = window.jokoDesktop?.sessionWindows;",
    "  if (!bridge) throw new Error('Task-window preload bridge is unavailable.');",
    "  const started = await bridge.beginDragPreview({",
    "    ...target, gestureId, label: 'Packaged conversation', hint: 'Open in new window',",
    "    palette: { surface: '#ffffff', border: '#d8d8d8', text: '#0d0d0d', muted: '#5f5f5f', accent: '#ff9800' }",
    "  });",
    "  const ended = cancel ? await bridge.endDragPreview(gestureId) : false;",
    "  const drop = await bridge.openIfDroppedOutside(gestureId);",
    "  const replay = await bridge.openIfDroppedOutside(gestureId);",
    "  return {",
    "    started: started === true, ended: ended === true, opened: drop?.opened === true,",
    "    replayedOpened: replay?.opened === true",
    "  };",
    "})()"
  ].join("\n"), true) as unknown;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Packaged smoke Task drag returned an invalid result.");
  }
  const result = value as Record<string, unknown>;
  if (Object.keys(result).sort().join(",") !== "ended,opened,replayedOpened,started"
    || typeof result["started"] !== "boolean" || typeof result["ended"] !== "boolean"
    || typeof result["opened"] !== "boolean"
    || typeof result["replayedOpened"] !== "boolean") {
    throw new Error("Packaged smoke Task drag returned an invalid result.");
  }
  return {
    started: result["started"],
    ended: result["ended"],
    opened: result["opened"],
    replayedOpened: result["replayedOpened"]
  };
}

async function openPackagedSmokeTaskWindow(
  owner: BrowserWindow,
  task: PackagedSmokeTask,
  profileId: string
): Promise<BrowserWindow> {
  const previous = new Set([...sessionWindows.values()].filter((window) => !window.isDestroyed()));
  const value = await owner.webContents.executeJavaScript([
    "(async () => {",
    "  const bridge = window.jokoDesktop?.sessionWindows;",
    "  if (!bridge) throw new Error('Task-window preload bridge is unavailable.');",
    `  const result = await bridge.open({ profileId: ${JSON.stringify(profileId)}, sessionId: ${JSON.stringify(task.sessionId)} });`,
    "  return result?.opened === true && Object.keys(result).join(',') === 'opened';",
    "})()"
  ].join("\n"), true) as unknown;
  if (value !== true) {
    throw new Error("Packaged smoke Task-window open returned an invalid result.");
  }
  const created = [...sessionWindows.values()].filter((window) => !window.isDestroyed() && !previous.has(window));
  const window = created[0];
  if (created.length !== 1 || window === undefined) {
    throw new Error("Packaged smoke explicit Task open did not create one independent window.");
  }
  assertPackagedSmokeTaskWindowOwner(window, { profileId, sessionId: task.sessionId });
  assertPackagedSmokeTaskWindowSet(new Set([...previous, window]));
  return window;
}

async function focusPackagedSmokeTaskDocument(window: BrowserWindow, purpose: "main" | "Task draft"): Promise<void> {
  const contents = window.webContents;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
  const focusDeadline = Date.now() + 5_000;
  while (!window.isDestroyed() && !window.isFocused() && Date.now() < focusDeadline) await waitForPackagedSmokePoll();
  if (window.isDestroyed() || contents.isDestroyed() || window.webContents !== contents || !window.isFocused()) {
    throw new Error(`Packaged smoke ${purpose} window did not receive focus in the original document.`);
  }
}

async function writePackagedSmokeTaskDraft(
  window: BrowserWindow,
  connection: DesktopManagedOrchestratorConnection,
  sessionId: string,
  text: string
): Promise<void> {
  assertPackagedSmokeTaskWindowOwner(window, { profileId: connection.profileId, sessionId });
  await focusPackagedSmokeTaskDocument(window, "Task draft");
  const nativeOwner = await window.webContents.executeJavaScript(
    "window.jokoDesktop?.sessionWindows?.getOwner()",
    true
  ) as unknown;
  if (typeof nativeOwner !== "object" || nativeOwner === null || Array.isArray(nativeOwner)
    || Object.keys(nativeOwner).sort().join(",") !== "draftSlot,profileId,sessionId") {
    throw new Error("Packaged smoke Task draft did not receive its exact native context.");
  }
  const context = nativeOwner as { readonly profileId?: unknown; readonly sessionId?: unknown; readonly draftSlot?: unknown };
  if (context.profileId !== connection.profileId || context.sessionId !== sessionId
    || typeof context.draftSlot !== "number" || !Number.isSafeInteger(context.draftSlot) || context.draftSlot < 0
    || context.draftSlot !== sessionWindows.contextForContents(window.webContents)?.draftSlot) {
    throw new Error("Packaged smoke Task draft received a different native context.");
  }
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const ready = await window.webContents.executeJavaScript(
      "Boolean(document.querySelector('.session-pane .composer-rich-editor__content[contenteditable=\"true\"]'))",
      true
    ) as unknown;
    if (ready === true) break;
    await waitForPackagedSmokePoll();
  }
  const inserted = await window.webContents.executeJavaScript([
    "(() => {",
    "  const editor = document.querySelector('.session-pane .composer-rich-editor__content[contenteditable=\"true\"]');",
    "  if (!(editor instanceof HTMLElement) || editor.textContent?.trim()) return false;",
    "  editor.focus();",
    "  const selection = window.getSelection();",
    "  selection?.selectAllChildren(editor);",
    "  selection?.collapseToEnd();",
    `  return document.execCommand('insertText', false, ${JSON.stringify(text)});`,
    "})()"
  ].join("\n"), true) as unknown;
  if (inserted !== true) throw new Error("Packaged smoke could not edit the Task composer.");
  await waitForPackagedSmokeTaskDraft(window, text, true);
  await waitForPackagedSmokeIndexedDraft(
    window,
    JSON.stringify([connection.serverId, connection.profileId, sessionId, `task-window:${context.draftSlot}`]),
    text,
    "task"
  );
}

async function waitForPackagedSmokeTaskDraft(window: BrowserWindow, text: string, requireSaved: boolean): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const observation: unknown = await waitForPackagedSmokeDeadline(window.webContents.executeJavaScript([
      "(() => {",
      "  const pane = document.querySelector('.session-pane');",
      "  const editor = pane?.querySelector('.composer-rich-editor__content');",
      "  return { text: editor?.textContent ?? '', saved: Boolean(pane?.querySelector('.draft-saved')) };",
      "})()"
    ].join("\n"), true), Math.max(1, deadline - Date.now()), "Task draft probe");
    if (typeof observation === "object" && observation !== null && !Array.isArray(observation)) {
      const result = observation as { readonly text?: unknown; readonly saved?: unknown };
      if (result.text === text && (!requireSaved || result.saved === true)) return;
    }
    await waitForPackagedSmokePoll();
  }
  throw new Error(requireSaved
    ? "Packaged smoke Task draft was not confirmed durable before the renderer crash."
    : "Packaged smoke Task draft was not restored after the renderer crash.");
}

async function waitForPackagedSmokeIndexedDraft(
  window: BrowserWindow,
  key: string,
  text: string,
  kind: "task" | "new-task"
): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const durable = await window.webContents.executeJavaScript([
      "(async () => {",
      "  const database = await new Promise((resolve, reject) => {",
      "    const request = indexedDB.open('joko-ui', 1);",
      "    request.onsuccess = () => resolve(request.result);",
      "    request.onerror = () => reject(request.error);",
      "  });",
      "  try {",
      "    return await new Promise((resolve, reject) => {",
      "      const request = database.transaction('drafts', 'readonly').objectStore('drafts')",
      `        .get(${JSON.stringify(key)});`,
      `      request.onsuccess = () => resolve(${kind === "task" ? "request.result?.draft?.text" : "request.result?.text"} === ${JSON.stringify(text)});`,
      "      request.onerror = () => reject(request.error);",
      "    });",
      "  } finally { database.close(); }",
      "})()"
    ].join("\n"), true) === true;
    if (durable) return;
    await waitForPackagedSmokePoll();
  }
  throw new Error(`Packaged smoke ${kind} draft was not durable before the renderer crash.`);
}

async function verifyPackagedSmokeNewTaskDraftCrash(window: BrowserWindow): Promise<void> {
  const connection = await window.webContents.executeJavaScript(
    "window.jokoDesktop.managedOrchestrator.getConnection()",
    true
  ) as unknown;
  if (typeof connection !== "object" || connection === null || Array.isArray(connection)
    || typeof (connection as Record<string, unknown>)["serverId"] !== "string"
    || typeof (connection as Record<string, unknown>)["profileId"] !== "string") {
    throw new Error("Packaged smoke new-task draft has no managed connection owner.");
  }
  const { serverId, profileId } = connection as DesktopManagedOrchestratorConnection;
  const draftKey = `new-session\u0000${serverId}\u0000${profileId}`;
  const draftText = "Joko new-task draft survives renderer recovery";
  await window.webContents.executeJavaScript("location.hash = '#/tasks/new'; true", true);
  const readyDeadline = Date.now() + 20_000;
  let editorReady = false;
  while (Date.now() < readyDeadline) {
    editorReady = await window.webContents.executeJavaScript(
      "Boolean(document.querySelector('.new-task-page .composer-rich-editor__content[contenteditable=\"true\"]'))",
      true
    ) === true;
    if (editorReady) break;
    await waitForPackagedSmokePoll();
  }
  if (!editorReady) throw new Error("Packaged smoke new-task composer did not become editable.");
  recordPackagedFullSmokeStage("new_task_draft_editor_ready");
  const inserted = await window.webContents.executeJavaScript([
    "(() => {",
    "  const editor = document.querySelector('.new-task-page .composer-rich-editor__content[contenteditable=\"true\"]');",
    "  if (!(editor instanceof HTMLElement) || editor.textContent?.trim()) return false;",
    "  editor.focus();",
    "  const selection = window.getSelection();",
    "  selection?.selectAllChildren(editor);",
    "  selection?.collapseToEnd();",
    `  return document.execCommand('insertText', false, ${JSON.stringify(draftText)});`,
    "})()"
  ].join("\n"), true) as unknown;
  if (inserted !== true) throw new Error("Packaged smoke could not edit the new-task composer.");
  await waitForPackagedSmokeIndexedDraft(window, draftKey, draftText, "new-task");
  recordPackagedFullSmokeStage("new_task_draft_durable");
  const contents = window.webContents;
  const lost = new Promise<void>((resolveLoss) => contents.once("render-process-gone", () => resolveLoss()));
  contents.forcefullyCrashRenderer();
  await waitForPackagedSmokeDeadline(lost, 10_000, "new-task renderer crash");
  recordPackagedFullSmokeStage("new_task_main_reload_started");
  await waitForPackagedSmokeOwnerDocument(window, "new-task crash reload", () => window.reload());
  recordPackagedFullSmokeStage("new_task_main_reload_dom_ready");
  const restoreDeadline = Date.now() + 20_000;
  let reconnectRequested = false;
  let lastObservation: Readonly<Record<string, boolean>> = { observed: false };
  const captureRecovery = async (): Promise<void> => {
    if (packagedSmokeResultPath === undefined) return;
    try {
      const image = await waitForPackagedSmokeDeadline((async () => {
        // The restored DOM can precede its compositor frame after a renderer
        // crash. Keep paint and capture inside the original evidence deadline.
        await contents.executeJavaScript("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))", true);
        return contents.capturePage();
      })(), 2_000, "new-task draft recovery capture");
      if (!image.isEmpty()) writeFileSync(`${packagedSmokeResultPath}.new-task-draft-recovery.png`, image.toPNG(), { flag: "wx", mode: 0o600 });
    } catch { /* The original recovery result remains authoritative. */ }
  };
  while (Date.now() < restoreDeadline) {
    const observation = await window.webContents.executeJavaScript([
      "(async () => {",
      "  const editor = document.querySelector('.new-task-page .composer-rich-editor__content');",
      "  const connectionScreen = Boolean(document.querySelector('.connection-screen'));",
      "  let reconnected = false;",
      // Linux runners may correctly have no secure persistent credential
      // storage. A new-task route has no explicit Profile, so a fresh renderer
      // then requires the same normal local-connect action as initial startup.
      `  if (connectionScreen && ${JSON.stringify(!reconnectRequested)}) {`,
      "    const connect = document.querySelector('button[data-managed-local-connect]');",
      "    if (connect instanceof HTMLButtonElement && !connect.disabled) {",
      "      const current = await window.jokoDesktop.managedOrchestrator.getConnection();",
      `      if (current?.serverId !== ${JSON.stringify(serverId)} || current?.profileId !== ${JSON.stringify(profileId)}) {`,
      "        throw new Error('New-task recovery crossed its managed connection owner.');",
      "      }",
      "      connect.click();",
      "      reconnected = true;",
      "    }",
      "  }",
      `  return { restored: editor?.textContent === ${JSON.stringify(draftText)}, reconnected, connectionScreen,`,
      "    newTaskRoute: location.hash.startsWith('#/tasks/new'), editorPresent: Boolean(editor),",
      "    editorEditable: editor?.getAttribute('contenteditable') === 'true' };",
      "})()"
    ].join("\n"), true) as unknown;
    if (typeof observation !== "object" || observation === null || Array.isArray(observation)) {
      throw new Error("Packaged smoke new-task recovery returned an invalid observation.");
    }
    const result = observation as Readonly<Record<string, boolean>>;
    lastObservation = result;
    if (result["reconnected"] === true) {
      reconnectRequested = true;
      recordPackagedSmokeProgress("new_task_draft_reconnected_after_renderer_crash");
    }
    if (result["restored"] === true) {
      recordPackagedFullSmokeStage("new_task_draft_restored_in_main");
      await captureRecovery();
      recordPackagedSmokeProgress("new_task_draft_recovered_after_renderer_crash");
      return;
    }
    await waitForPackagedSmokePoll();
  }
  await captureRecovery();
  throw new Error(`Packaged smoke new-task draft was not restored after the renderer crash: ${JSON.stringify(lastObservation)}.`);
}

async function waitForPackagedSmokeTaskPresentation(
  window: BrowserWindow,
  task: PackagedSmokeTask,
  owner: DesktopSessionWindowOwner,
  previousDocument?: number
): Promise<void> {
  // A replacement has to commit a new Document and mount the Task UI. Probe
  // the current main frame so a pending subresource cannot mask either state.
  const deadline = Date.now() + (previousDocument === undefined ? 20_000 : 40_000);
  const contentsId = window.webContents.id;
  let lastObservation: Readonly<Record<string, boolean | number>> = { observed: false };
  while (Date.now() < deadline) {
    if (window.isDestroyed() || window.webContents.isDestroyed()) {
      throw new Error("Packaged smoke Task window retired before its product UI loaded.");
    }
    try {
      const value = await waitForPackagedSmokeDeadline(window.webContents.mainFrame.executeJavaScript([
        "(async () => {",
        `  const sessionId = ${JSON.stringify(task.sessionId)};`,
        "  const taskOwner = await window.jokoDesktop?.sessionWindows?.getOwner?.();",
        "  const timelines = [...document.querySelectorAll('[data-timeline-session-id]')];",
        "  const timeline = timelines.find((element) => element.getAttribute('data-timeline-session-id') === sessionId);",
        "  const pane = timeline?.closest('.session-pane');",
        "  const root = document.getElementById('root');",
        "  const fullState = document.querySelector('.full-state');",
        "  return {",
        "    rootMounted: Boolean(root && root.childElementCount > 0), rootChildCount: root?.childElementCount ?? 0,",
        "    fullState: Boolean(fullState), ariaBusy: fullState?.getAttribute('aria-busy') === 'true',",
        "    fullStateButtonCount: fullState?.querySelectorAll('button').length ?? 0,",
        "    appErrorBoundary: Boolean(document.querySelector('.error-boundary--app')),",
        "    routeErrorBoundary: Boolean(document.querySelector('.error-boundary--route')),",
        "    timeOrigin: performance.timeOrigin, href: location.href,",
        "    origin: location.origin,",
        "    hash: location.hash,",
        "    product: Boolean(document.querySelector('.app')),",
        "    connectionScreen: Boolean(document.querySelector('.connection-screen')),",
        "    localServiceState: document.querySelector('.connection-screen .local-connection-card')?.getAttribute('data-state'),",
        "    connectionAlert: document.querySelector('.connection-screen [role=alert]')?.textContent ?? '',",
        "    preload: typeof window.jokoDesktop?.window?.close === 'function' &&",
        "      typeof window.jokoDesktop?.sessionWindows?.open === 'function' &&",
        "      typeof window.jokoDesktop?.sessionWindows?.getOwner === 'function',",
        "    ownerProfileId: taskOwner?.profileId ?? '',",
        "    ownerSessionId: taskOwner?.sessionId ?? '',",
        "    nodeGlobalsAbsent: typeof require === 'undefined' && typeof process === 'undefined',",
        "    timelineCount: timelines.length,",
        "    sessionId: timeline?.getAttribute('data-timeline-session-id') ?? '',",
        "    displayName: pane instanceof HTMLElement ? pane.getAttribute('aria-label') ?? '' : ''",
        "  };",
        "})()"
      ].join("\n"), true) as Promise<unknown>, 2_000, "Task product presentation probe");
      if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        const observation = value as Record<string, unknown>;
        const timeOrigin = observation["timeOrigin"];
        const documentMatches = typeof timeOrigin === "number" && Number.isFinite(timeOrigin)
          && timeOrigin > 0 && timeOrigin !== previousDocument;
        lastObservation = {
          documentMatches,
          loadingMainFrame: window.webContents.isLoadingMainFrame(),
          rootMounted: observation["rootMounted"] === true,
          rootChildCount: typeof observation["rootChildCount"] === "number" && Number.isSafeInteger(observation["rootChildCount"]) ? observation["rootChildCount"] : -1,
          fullState: observation["fullState"] === true,
          ariaBusy: observation["ariaBusy"] === true,
          fullStateButtonCount: typeof observation["fullStateButtonCount"] === "number" && Number.isSafeInteger(observation["fullStateButtonCount"]) ? observation["fullStateButtonCount"] : -1,
          appErrorBoundary: observation["appErrorBoundary"] === true,
          routeErrorBoundary: observation["routeErrorBoundary"] === true,
          product: observation["product"] === true,
          connectionScreen: observation["connectionScreen"] === true,
          localServiceRetryable: observation["localServiceState"] === "retryableError",
          connectionTimedOut: typeof observation["connectionAlert"] === "string" && /signal timed out/i.test(observation["connectionAlert"]),
          preload: observation["preload"] === true,
          nodeGlobalsAbsent: observation["nodeGlobalsAbsent"] === true,
          ownerProfileMatches: observation["ownerProfileId"] === owner.profileId,
          ownerSessionMatches: observation["ownerSessionId"] === owner.sessionId,
          timelineCount: typeof observation["timelineCount"] === "number" && Number.isSafeInteger(observation["timelineCount"]) ? observation["timelineCount"] : -1,
          timelineSessionMatches: observation["sessionId"] === task.sessionId,
          displayNameMatches: observation["displayName"] === task.displayName,
          originMatches: observation["origin"] === "joko://app",
          hashMatches: observation["hash"] === `#/tasks/${encodeURIComponent(task.sessionId)}`
        };
        if (documentMatches && observation["product"] === true
          && observation["connectionScreen"] === false
          && observation["preload"] === true
          && observation["nodeGlobalsAbsent"] === true
          && observation["ownerProfileId"] === owner.profileId
          && observation["ownerSessionId"] === owner.sessionId
          && observation["timelineCount"] === 1
          && observation["sessionId"] === task.sessionId
          && observation["displayName"] === task.displayName) {
          const href = String(observation["href"]);
          const url = new URL(href);
          if (observation["origin"] !== "joko://app"
            || url.protocol !== "joko:" || url.hostname !== "app" || url.port !== ""
            || url.username !== "" || url.password !== ""
            || [...url.searchParams.keys()].sort().join(",") !== "bootSession,sessionWindow"
            || url.searchParams.get("sessionWindow") !== "1"
            || url.searchParams.get("bootSession") !== task.sessionId
            || url.hash !== `#/tasks/${encodeURIComponent(task.sessionId)}`) {
            throw new Error("Packaged smoke Task window loaded an untrusted or inexact entry URL.");
          }
          return;
        }
      }
    } catch (error) {
      if (window.isDestroyed() || window.webContents.isDestroyed()) throw error;
    }
    await waitForPackagedSmokePoll();
  }
  process.stderr.write(`JOKO_DESKTOP_TASK_PRESENTATION_STATE ${JSON.stringify(lastObservation)}\n`);
  process.stderr.write(`JOKO_DESKTOP_TASK_CONNECTION_REQUESTS ${JSON.stringify(
    packagedSmokeRecentRequests.filter((request) => request.contents === contentsId)
  )}\n`);
  process.stderr.write(`JOKO_DESKTOP_PENDING_RPC ${JSON.stringify([...packagedSmokeRequests].map(([id, value]) => ({
    id, method: value.method, path: value.path, contents: value.contents, headers: value.headers, ageMs: Date.now() - value.started
  })))}\n`);
  if (packagedSmoke && packagedSmokeResultPath !== undefined && !window.isDestroyed() && !window.webContents.isDestroyed()) {
    try {
      const image = await waitForPackagedSmokeDeadline(window.webContents.capturePage(), 2_000, "Task presentation failure capture");
      if (!image.isEmpty()) writeFileSync(`${packagedSmokeResultPath}.task-presentation.png`, image.toPNG(), { flag: "wx", mode: 0o600 });
    } catch { /* The original presentation failure remains authoritative. */ }
  }
  throw new Error(`Packaged smoke Task product UI did not become ready (${task.sessionId}; ${JSON.stringify(lastObservation)}).`);
}

function waitForPackagedSmokePoll(): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
}

function finishPackagedSmoke(result: string, exitCode: number): void {
  if (packagedSmokeFinishing) return;
  packagedSmokeFinishing = true;
  recordPackagedSmokeProgress("finish_started");
  if (process.platform === "darwin") {
    // One-shot queue receipts distinguish a pending retirement Promise from
    // stalled Main scheduling after the final renderer-crash probe.
    process.nextTick(() => recordPackagedSmokeProgress(`finish_main_next_tick:${Date.now()}`));
    queueMicrotask(() => recordPackagedSmokeProgress(`finish_main_microtask:${Date.now()}`));
    setImmediate(() => recordPackagedSmokeProgress(`finish_main_immediate:${Date.now()}`));
    const queueReceipt = setTimeout(() => recordPackagedSmokeProgress(`finish_main_timer:${Date.now()}`), 1_000);
    queueReceipt.unref();
  }
  disposeDesktopUpdateLifecycle();
  if (packagedSmokeResultPath !== undefined) {
    try {
      writeFileSync(packagedSmokeResultPath, `${result}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    } catch {
      // The process exit still makes a duplicate or unwritable result fail in
      // the parent harness; never overwrite an existing marker.
    }
  }
  const runtime = managedOrchestratorRuntime;
  managedOrchestratorRuntime = undefined;
  recordPackagedSmokeProgress("peer_agent_retirement_started");
  recordPackagedSmokeProgress(`peer_agent_retirement_started_at:${Date.now()}`);
  const retirePeerAgent = (desktopDevicePeerAgentLifecycle?.dispose() ?? Promise.resolve()).then(
    () => { recordPackagedSmokeProgress("peer_agent_retirement_completed"); },
    (error: unknown) => { recordPackagedSmokeProgress("peer_agent_retirement_failed"); throw error; }
  );
  if (runtime === undefined) {
    recordPackagedSmokeProgress("finish_without_runtime");
    void retirePeerAgent.finally(() => exitPackagedSmokeProcess(exitCode));
    return;
  }
  recordPackagedSmokeProgress("runtime_stop_started");
  void retirePeerAgent.then(() => {
    recordPackagedSmokeProgress("runtime_stop_dispatch_started");
    return runtime.stop();
  }).then(
    () => {
      recordPackagedSmokeProgress("runtime_stop_completed");
      exitPackagedSmokeProcess(exitCode);
    },
    () => {
      recordPackagedSmokeProgress("runtime_stop_failed");
      process.stderr.write("JOKO_DESKTOP_SMOKE_MANAGED_ORCHESTRATOR_STOP_FAILED\n");
      exitPackagedSmokeProcess(1);
    }
  );
}

function recordPackagedSmokeProgress(step: string): void {
  if (!packagedSmokeRequested || packagedSmokeResultPath === undefined) return;
  try {
    appendFileSync(`${packagedSmokeResultPath}.progress`, `${step}\n`, { encoding: "utf8", mode: 0o600 });
  } catch {
    // The terminal result remains authoritative.
  }
}

function recordPackagedFullSmokeStage(stage: string): void {
  if (app.isPackaged && packagedSmoke && packagedSmokeScope === "full") {
    recordPackagedSmokeProgress(`${stage}:${Date.now()}`);
  }
}

function admitPackagedSmokeLateNativeCallback(): boolean {
  if (!packagedSmoke || !packagedSmokeFinishing || packagedSmokeLateNativeCallbackCount >= 8) return false;
  packagedSmokeLateNativeCallbackCount += 1;
  return true;
}

function recordPackagedSmokeLateNativePhase(phase: string): void {
  if (!packagedSmoke || !packagedSmokeFinishing) return;
  try { process.stderr.write(`JOKO_DESKTOP_SMOKE_LATE_NATIVE ${phase}\n`); }
  catch { /* Diagnostics never own the native callback. */ }
  recordPackagedSmokeProgress(phase);
}

function recordPackagedSmokeNativeCleanup(stage: string): void {
  if (packagedSmoke) recordPackagedSmokeProgress(`native_cleanup_${stage}:${Date.now()}`);
}

function observePackagedSmokeDesktopOpenIntent(
  intent: DesktopInboundOpenIntent,
  source: DesktopOpenIntentIngressSource
): boolean {
  if (!packagedSmoke || packagedSmokeScope !== "full") return false;
  if (source === "coldArgv") {
    if (intent.kind === "focus" && intent.source === "packaged-smoke-cold") {
      recordPackagedSmokeProgress("system_handoff_cold_argv_ingress");
    }
    return false;
  }
  if (source !== "secondInstance") return false;
  const resolveIntent = resolvePackagedSmokeSecondInstanceIntent;
  if (resolveIntent === undefined) return false;
  resolvePackagedSmokeSecondInstanceIntent = undefined;
  packagedSmokeSecondInstanceAwaitingAcknowledgement = true;
  packagedSmokeSecondInstanceDelivery = undefined;
  packagedSmokeSecondInstanceAcknowledged = false;
  recordPackagedSmokeProgress("system_handoff_second_instance_ingress");
  resolveIntent(intent);
  return true;
}

function waitForPackagedSmokeSecondInstanceIntent(): Promise<DesktopInboundOpenIntent> {
  return new Promise((resolveIntent, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error("Packaged smoke did not receive the second-instance open intent."));
    }, 30_000);
    timeout.unref();
    void packagedSmokeSecondInstanceIntent.then((intent) => {
      clearTimeout(timeout);
      resolveIntent(intent);
    });
  });
}

type DesktopUiWindowIdentity =
  | {
      readonly kind: "session";
      readonly id: string;
      readonly messageEventId?: string;
      readonly messageId?: string;
    }
  | { readonly kind: "partner"; readonly owner: DesktopPartnerWindowOwner }
  | { readonly kind: "extension"; readonly id: string; readonly profileId: string; readonly serverId: string };

async function loadUi(window: BrowserWindow, identity?: DesktopUiWindowIdentity): Promise<void> {
  const withWindowIdentity = (value: string): string => {
    if (identity === undefined) return value;
    if (identity.kind === "extension") return extensionWindowEntryUrl(value, {
      extensionId: identity.id, profileId: identity.profileId, serverId: identity.serverId
    });
    if (identity.kind === "partner") return partnerWindowEntryUrl(value, identity.owner);
    const url = new URL(value);
    url.search = "";
    if (identity.kind === "session") {
      url.searchParams.set("sessionWindow", "1");
      url.searchParams.set("bootSession", identity.id);
      url.hash = sessionWindowRouteHash(identity.id, identity);
    }
    return url.href;
  };
  if (navigationPolicy.developmentUrl !== undefined) {
    await window.loadURL(withWindowIdentity(navigationPolicy.developmentUrl));
    return;
  }
  await verifyPackagedWebBundle(packagedEntryPath);
  await window.loadURL(withWindowIdentity(DESKTOP_APP_ENTRY_URL));
}

function desktopRendererLossError(
  kind: "main" | "session" | "extension" | "runtime",
  details: { readonly reason: string; readonly exitCode: number }
): Error {
  const surface = kind === "main"
    ? "application"
    : kind === "runtime" ? "runtime resource window" : kind === "extension" ? "Extension window" : "task window";
  return new Error(
    `The ${surface} renderer stopped unexpectedly (${details.reason}, exit ${details.exitCode}).`
  );
}

async function presentDesktopWindowLoadFailure(
  kind: "main" | "session" | "extension" | "runtime",
  error: unknown,
  attempt: number,
  preferredOwner?: BrowserWindow
): Promise<DesktopWindowLoadFailureAction> {
  const labels = desktopWindowLoadFailureLabels(applicationMenuLocale, kind, attempt);
  const main = kind === "main";
  const options: MessageBoxOptions = {
    type: "error",
    title: labels.title,
    message: labels.message,
    detail: `${safeSmokeError(error)}${labels.attemptDetail}`,
    buttons: labels.buttons,
    defaultId: 0,
    cancelId: 1,
    noLink: true
  };
  const dialogOwner = preferredOwner !== undefined && !preferredOwner.isDestroyed() && preferredOwner.isVisible()
    ? preferredOwner
    : !main && mainWindow !== undefined && !mainWindow.isDestroyed() && mainWindow.isVisible()
      ? mainWindow
      : undefined;
  const result = dialogOwner === undefined
    ? await dialog.showMessageBox(options)
    : await dialog.showMessageBox(dialogOwner, options);
  return result.response === 0 ? "retry" : "close";
}

async function loadGlobalVoiceOverlayUi(window: BrowserWindow): Promise<void> {
  if (navigationPolicy.developmentUrl === undefined) await verifyPackagedWebBundle(packagedEntryPath);
  await window.loadURL(globalVoiceOverlayEntryUrl(navigationPolicy.developmentUrl ?? DESKTOP_APP_ENTRY_URL));
}

async function registerGlobalVoiceShortcut(value: unknown): Promise<DesktopGlobalVoiceShortcutResult> {
  const shortcut = parseDesktopGlobalVoiceShortcut(value);
  clearGlobalVoiceShortcutRecoveryFailure();
  return waylandVoice ? waylandVoice.register(shortcut) : globalVoiceShortcutBinding.register(shortcut);
}

function reserveMacGlobalVoiceFunctionKey(): void {
  // Electron owns the bare accelerator so the native listen-only observer does not leak it forward.
}

function pendingGlobalVoiceShortcutRecoveryTarget(): GlobalVoiceShortcutRecoveryTarget {
  if (process.platform !== "darwin" || globalVoiceShortcutRecordingActive()) return { kind: "none" };
  const contents = mainWindow?.webContents;
  if (contents === undefined || contents.isDestroyed()) return { kind: "none" };
  const desired = globalVoiceShortcutBinding.desiredSnapshot();
  const shortcut = desired.shortcut;
  if (shortcut === "disabled" || nativeVoiceShortcutTarget(shortcut, "darwin") === undefined) {
    return { kind: "none" };
  }
  const registered = globalVoiceNativeRegistration.current();
  if (registered !== undefined && globalVoiceShortcutsEqual(registered, shortcut)
    && globalVoiceNativeShortcut.isReady()) return { kind: "none" };
  if (globalVoiceNativeShortcut.isStarting()) return { kind: "wait" };
  return {
    kind: "register",
    revision: desired.revision,
    shortcut
  };
}

async function recoverGlobalVoiceShortcut(
  shortcut: DesktopGlobalVoiceShortcut,
  revision: number
): Promise<"registered" | "permission" | "failed" | "superseded"> {
  return globalVoiceShortcutBinding.recover(shortcut, revision, () => !globalVoiceShortcutRecordingActive());
}

function completeGlobalVoiceShortcutRecovery(): void {
  clearGlobalVoiceShortcutRecoveryFailure();
  const contents = mainWindow?.webContents;
  if (contents === undefined || contents.isDestroyed()) return;
  contents.send(DESKTOP_CHANNELS.globalVoiceShortcutRecovered);
}

function recordGlobalVoiceShortcutRecoveryFailure(): void {
  if (globalVoiceShortcutRecoveryFailurePending) return;
  globalVoiceShortcutRecoveryFailurePending = true;
  const contents = mainWindow?.webContents;
  if (contents === undefined || contents.isDestroyed()) return;
  contents.send(DESKTOP_CHANNELS.globalVoiceShortcutRecoveryFailed);
}

function clearGlobalVoiceShortcutRecoveryFailure(): void {
  globalVoiceShortcutRecoveryFailurePending = false;
}

function consumeGlobalVoiceShortcutRecoveryFailure(_contents: WebContents): { readonly failed: boolean } {
  return { failed: globalVoiceShortcutRecoveryFailurePending };
}

function globalVoiceShortcutsEqual(
  left: DesktopGlobalVoiceShortcut,
  right: DesktopGlobalVoiceShortcut
): boolean {
  return left.code === right.code
    && left.meta === right.meta
    && left.ctrl === right.ctrl
    && left.alt === right.alt
    && left.shift === right.shift
    && left.fn === right.fn;
}

function unregisterVoiceAndAwayGuardShortcuts(): void {
  waylandVoice?.stop();
  desktopAwayGuard?.configureShortcut(null);
  globalVoiceShortcutBinding.clear();
}

function activateGlobalVoiceShortcut(): void {
  const pressed = pressGlobalVoiceInput("shortcut");
  if (!pressed.accepted) return;
  globalVoiceInputLease.release(pressed.lease, "tap");
}

function pressGlobalVoiceInput(source: GlobalVoiceInputSource) {
  if (globalVoiceAdmissionUnavailable() || externalTextInsertionCoordinator.busy()) {
    return Object.freeze({ accepted: false as const, reason: "recording-transition" as const });
  }
  const recording = globalVoiceInputLease.snapshot();
  if (recording.state !== "idle" && recording.source !== source) {
    return Object.freeze({
      accepted: false as const,
      reason: recording.state === "uncertain"
        ? "recording-uncertain" as const
        : "recording-transition" as const
    });
  }
  return globalVoiceInputLease.press(source);
}

function globalVoiceAdmissionUnavailable(): boolean {
  return quitting || globalVoiceExitAdmissionClosed || managedOrchestratorExitFence.shutdownStarted;
}

function captureMacShortcutApplicationTarget(): ShortcutVoiceDocumentTarget | undefined {
  const window = BrowserWindow.getFocusedWindow();
  if (window === null || window.isDestroyed() || !window.isFocused()) return undefined;
  const contents = window.webContents;
  if (!isTrustedClipboardWriteContents(contents)) return undefined;
  const occurrence = nativeGamepadDocuments.currentFor(contents);
  if (occurrence === undefined) return undefined;
  const isCurrentDocument = (): boolean => !window.isDestroyed() && window.webContents === contents
    && !contents.isDestroyed() && !contents.isCrashed() && !contents.isLoadingMainFrame()
    && trustedApplicationWindowForContents(contents) === window && isTrustedClipboardWriteContents(contents)
    && nativeGamepadDocuments.isCurrent(contents, occurrence);
  if (!isCurrentDocument()) return undefined;
  return captureShortcutVoiceDocumentTarget({
    contents,
    isCurrentDocument,
    focus: () => {
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
      contents.focus();
    }
  });
}

async function cancelGlobalVoiceForExit(): Promise<void> {
  const recording = globalVoiceInputLease.snapshot();
  if (recording.state === "idle") {
    resetGlobalVoicePresentation();
    return;
  }
  await settleGlobalVoiceForExit(globalVoiceInputLease);
}

function startGlobalVoiceInputLease(
  generation: number,
  source: GlobalVoiceInputSource
): boolean {
  const mode = globalVoiceStartModes.get(generation) ?? "start";
  globalVoiceStartModes.delete(generation);
  if (globalVoiceAdmissionUnavailable() || globalVoiceShortcutRecordingActive()
    || externalTextInsertionCoordinator.busy() || desktopVoiceConversationHost?.active) return false;
  const recording = globalVoiceInputLease.snapshot();
  if (recording.state === "idle" || recording.generation !== generation || recording.source !== source
    || globalVoiceActiveGeneration !== undefined) return false;
  const generationValue = globalVoiceGenerationValue(generation);
  globalVoiceActiveGeneration = generation;
  const original = globalVoiceRetry?.failedGeneration;
  globalVoiceRetry = undefined;
  globalVoiceCancellingGeneration = undefined;
  globalVoiceCommitFence = { generation, state: "open", replay: mode === "replay" };
  if (mode === "replay") {
    if (original === undefined || !macShortcutVoicePasteTarget.transferForRetry(original, generation)) {
      if (original !== undefined) sendGlobalVoiceCommand({ type: "cancel", generation: globalVoiceGenerationValue(original) });
      failGlobalVoiceGeneration(generation, "insertion");
      return false;
    }
    setGlobalVoiceStatus({ state: "starting", generation: generationValue });
    if (sendGlobalVoiceCommand({ type: "replay", generation: generationValue, original: globalVoiceGenerationValue(original) })) return true;
    failGlobalVoiceGeneration(generation, "service");
    return false;
  }
  macShortcutVoicePasteTarget.retire();
  let targetCategory: import("@joko/contracts").VoiceInputTarget | undefined;
  if (source === "hardware") {
    targetCategory = dedicatedHardwareSystemVoiceController?.categoryForActiveRecording(generation);
  } else {
    macShortcutVoicePasteTarget.capture(generation, process.platform);
    targetCategory = macShortcutVoicePasteTarget.category(generation);
  }
  beginGlobalVoiceSystemAudio();
  setGlobalVoiceStatus({ state: "starting", generation: generationValue });
  try {
    showGlobalVoiceOverlay();
  } catch {
    failGlobalVoiceGeneration(generation, "service");
    return false;
  }
  if (sendGlobalVoiceCommand({ type: mode, generation: generationValue,
    ...(targetCategory === undefined ? {} : { targetCategory }) })) return true;
  failGlobalVoiceGeneration(generation, "service");
  return false;
}

function stopGlobalVoiceInputLease(
  generation: number,
  source: GlobalVoiceInputSource,
  reason: VoiceLeaseStopReason
): void | Promise<void> {
  const recording = globalVoiceInputLease.snapshot();
  if (recording.state === "idle" || recording.generation !== generation || recording.source !== source) return;
  if (globalVoiceActiveGeneration !== generation) {
    failGlobalVoiceGeneration(generation, "service");
    return;
  }
  const stopped = new Promise<void>((resolve, reject) => {
    const prior = globalVoiceStopWaiters.get(generation);
    if (prior !== undefined) {
      clearTimeout(prior.timeout);
      prior.reject(new Error("Global voice stop was superseded."));
    }
    const timeout = setTimeout(() => {
      if (globalVoiceStopWaiters.get(generation)?.timeout !== timeout) return;
      globalVoiceStopWaiters.delete(generation);
      markGlobalVoiceStopUncertain(generation);
      reject(new Error("Global voice stop was not acknowledged."));
    }, 30_000);
    timeout.unref();
    globalVoiceStopWaiters.set(generation, { resolve, reject, timeout });
  });
  if (reason === "cancel") {
    macShortcutVoicePasteTarget.retire(generation);
    globalVoiceCancellingGeneration = generation;
    if (globalVoiceCommitFence?.generation === generation) globalVoiceCommitFence.state = "consumed";
    if (!sendGlobalVoiceCommand({
      type: "cancel",
      generation: globalVoiceGenerationValue(generation)
    })) rejectGlobalVoiceStop(generation, new Error("Global voice cancellation could not be delivered."));
  } else {
    submitGlobalVoiceShortcut(generation);
  }
  return stopped;
}

function rejectGlobalVoiceStop(generation: number, error: Error): void {
  const waiter = globalVoiceStopWaiters.get(generation);
  if (waiter === undefined) return;
  globalVoiceStopWaiters.delete(generation);
  clearTimeout(waiter.timeout);
  markGlobalVoiceStopUncertain(generation);
  waiter.reject(error);
}

function acknowledgeGlobalVoiceInputStopped(generation: number): boolean {
  const snapshot = globalVoiceInputLease.snapshot();
  if (snapshot.state === "idle" || snapshot.generation !== generation
    || !globalVoiceInputLease.acknowledgeStopped(generation)) return false;
  const waiter = globalVoiceStopWaiters.get(generation);
  if (waiter === undefined) return true;
  globalVoiceStopWaiters.delete(generation);
  clearTimeout(waiter.timeout);
  waiter.resolve();
  return true;
}

function submitGlobalVoiceShortcut(generation: number): boolean {
  const recording = globalVoiceInputLease.snapshot();
  if (globalVoiceActiveGeneration !== generation || recording.state === "idle"
    || recording.generation !== generation) return false;
  const generationValue = globalVoiceGenerationValue(generation);
  setGlobalVoiceStatus({
    state: "submitting",
    generation: generationValue,
    transcript: globalVoiceStatus.generation === generationValue && globalVoiceStatus.state === "listening"
      ? globalVoiceStatus.transcript
      : ""
  });
  if (sendGlobalVoiceCommand({ type: "submit", generation: generationValue })) return true;
  failGlobalVoiceGeneration(generation, "service");
  return false;
}

function handleNativeGlobalVoiceShortcutPhase(phase: "start" | "tap" | "end"): void {
  if (phase === "start") {
    const pressed = pressGlobalVoiceInput("shortcut");
    if (pressed.accepted) globalVoiceShortcutPressLease = pressed.lease;
    return;
  }
  const lease = globalVoiceShortcutPressLease;
  globalVoiceShortcutPressLease = undefined;
  if (lease !== undefined) globalVoiceInputLease.release(lease, phase === "tap" ? "tap" : "hold");
}

function globalVoiceShortcutRecordingActive(): boolean {
  return globalVoiceShortcutCaptureSubscriptions.recording()
    || applicationMenuConfigurationState.snapshot().configuration.shortcutRecording;
}

async function startGlobalVoiceShortcutCapture(contents: WebContents): Promise<boolean> {
  if (contents.isDestroyed()) return false;
  const started = await globalVoiceShortcutCaptureSubscriptions.start(contents);
  if (!started) return false;
  if (!contents.isDestroyed()) return true;
  globalVoiceShortcutCaptureSubscriptions.stop(contents);
  return false;
}

function stopGlobalVoiceShortcutCapture(contents?: WebContents): void {
  globalVoiceShortcutCaptureSubscriptions.stop(contents);
}

function suspendShortcutsForRecording(owner: string): Promise<void> {
  waylandVoice?.suspend(owner);
  desktopAwayGuard?.setShortcutRecording(true);
  return globalVoiceShortcutBinding.suspend(owner);
}

async function restoreShortcutsAfterRecording(owner: string): Promise<void> {
  waylandVoice?.resume(owner);
  try {
    const result = await globalVoiceShortcutBinding.resume(owner);
    if (result === "failed") recordGlobalVoiceShortcutRecoveryFailure();
    else if (result === "registered" && globalVoiceShortcutRecoveryFailurePending) {
      completeGlobalVoiceShortcutRecovery();
    }
  } catch {
    recordGlobalVoiceShortcutRecoveryFailure();
  } finally {
    // Voice gets the first chance to bind a newly recorded key. Another
    // window or native capture may still own the recording suspension.
    desktopAwayGuard?.setShortcutRecording(globalVoiceShortcutRecordingActive());
  }
}

function handleGlobalVoiceShortcutRestartLimit(): void {
  const registered = globalVoiceShortcutBinding.invalidateNativeBinding();
  stopGlobalVoiceShortcutCapture();
  globalVoiceShortcutPressLease = undefined;
  globalVoiceInputLease.cancelSource("shortcut");
  if (registered) recordGlobalVoiceShortcutRecoveryFailure();
}

function sendGlobalVoiceCommand(command: DesktopGlobalVoiceCommand): boolean {
  const contents = mainWindow?.webContents;
  if (contents === undefined || contents.isDestroyed()) return false;
  try {
    contents.send(DESKTOP_CHANNELS.globalVoiceCommand, command);
    return true;
  } catch {
    return false;
  }
}

function beginGlobalVoiceSystemAudio(): void {
  const previous = globalVoiceSystemAudioOwner;
  const owner = ++globalVoiceSystemAudioOwnerSequence;
  globalVoiceSystemAudioOwner = owner;
  if (globalVoiceMuteSystemAudio) void globalVoiceSystemAudio.acquire(owner).catch(() => undefined);
  if (previous !== undefined) void globalVoiceSystemAudio.release(previous).catch(() => undefined);
}

function stopGlobalVoiceSystemAudio(): void {
  const owner = globalVoiceSystemAudioOwner;
  globalVoiceSystemAudioOwner = undefined;
  if (owner !== undefined) void globalVoiceSystemAudio.release(owner).catch(() => undefined);
}

function setGlobalVoiceMuteSystemAudio(enabled: boolean): void {
  globalVoiceMuteSystemAudio = enabled;
  const owner = globalVoiceSystemAudioOwner;
  if (owner === undefined) return;
  if (enabled) void globalVoiceSystemAudio.acquire(owner).catch(() => undefined);
  else void globalVoiceSystemAudio.release(owner).catch(() => undefined);
}

function showGlobalVoiceOverlay(): void {
  const existing = globalVoiceOverlayWindow;
  if (existing !== undefined && !existing.isDestroyed()) {
    positionGlobalVoiceOverlay(existing);
    existing.showInactive();
    existing.webContents.send(DESKTOP_CHANNELS.globalVoiceStatus, globalVoiceStatus);
    return;
  }
  const window = new BrowserWindow({
    width: 532,
    height: 196,
    minWidth: 532,
    minHeight: 196,
    maxWidth: 532,
    maxHeight: 196,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    hasShadow: false,
    title: "Joko Voice Input",
    webPreferences: {
      preload: join(sourceDirectory, "voice-overlay-preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      safeDialogs: true,
      spellcheck: false,
      backgroundThrottling: false
    }
  });
  globalVoiceOverlayWindow = window;
  window.on("show", restoreDesktopAppPresence);
  window.on("hide", restoreDesktopAppPresence);
  window.once("closed", restoreDesktopAppPresence);
  positionGlobalVoiceOverlay(window);
  window.setAlwaysOnTop(true, process.platform === "darwin" ? "floating" : "pop-up-menu");
  if (process.platform === "darwin") window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event, url) => {
    if (!isAllowedGlobalVoiceOverlayNavigation(url, navigationPolicy)) event.preventDefault();
  });
  window.webContents.on("will-redirect", (event, url) => {
    if (!isAllowedGlobalVoiceOverlayNavigation(url, navigationPolicy)) event.preventDefault();
  });
  window.webContents.on("will-attach-webview", (event) => event.preventDefault());
  window.webContents.on("select-bluetooth-device", (event, _devices, callback) => {
    event.preventDefault();
    callback("");
  });
  window.once("ready-to-show", () => {
    if (globalVoiceStatus.state !== "idle" && !window.isDestroyed()) window.showInactive();
  });
  window.webContents.on("did-finish-load", () => {
    if (!window.isDestroyed()) window.webContents.send(DESKTOP_CHANNELS.globalVoiceStatus, globalVoiceStatus);
  });
  window.webContents.on("render-process-gone", () => {
    if (globalVoiceOverlayWindow !== window || quitting) return;
    globalVoiceOverlayWindow = undefined;
    if (!window.isDestroyed()) window.destroy();
    const generation = currentGlobalVoiceGeneration();
    if (generation !== undefined) failGlobalVoiceGeneration(generation, "service");
  });
  window.on("closed", () => {
    if (globalVoiceOverlayWindow === window) globalVoiceOverlayWindow = undefined;
  });
  void loadGlobalVoiceOverlayUi(window).catch(() => {
    if (!window.isDestroyed()) window.destroy();
    const generation = currentGlobalVoiceGeneration();
    if (generation !== undefined) failGlobalVoiceGeneration(generation, "service");
  });
}

function positionGlobalVoiceOverlay(window: BrowserWindow): void {
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const area = display.workArea;
  const bounds = window.getBounds();
  window.setPosition(
    Math.round(area.x + (area.width - bounds.width) / 2),
    Math.round(area.y + area.height * 0.86 - bounds.height / 2),
    false
  );
}

function exitPackagedSmokeProcess(exitCode: number): never {
  // The isolated smoke has already synchronously committed its result and
  // awaited managed-Orchestrator termination. Avoid depending on Electron's native
  // shutdown pump, which is not part of this forced test-only exit path.
  recordPackagedSmokeProgress("process_exit_started");
  const reallyExit = (process as NodeJS.Process & {
    readonly reallyExit?: (code?: number) => never;
  }).reallyExit;
  if (reallyExit !== undefined) reallyExit.call(process, exitCode);
  process.exit(exitCode);
}

function setGlobalVoiceStatus(status: DesktopGlobalVoiceStatus): void {
  if (status.state === "idle" || status.state === "error") stopGlobalVoiceSystemAudio();
  globalVoiceStatus = Object.freeze(status);
  const overlay = globalVoiceOverlayWindow;
  if (overlay !== undefined && !overlay.isDestroyed()) {
    overlay.webContents.send(DESKTOP_CHANNELS.globalVoiceStatus, globalVoiceStatus);
  }
}

function mayAcceptGlobalVoiceStatus(status: DesktopGlobalVoiceStatus): boolean {
  if (status.state === "idle" || status.state === "error") return true;
  if (globalVoiceStatus.generation !== status.generation) return status.state === "starting";
  if (status.state === "starting") return globalVoiceStatus.state === "starting";
  if (status.state === "listening") {
    return globalVoiceStatus.state === "starting" || globalVoiceStatus.state === "listening";
  }
  return globalVoiceStatus.state === "starting"
    || globalVoiceStatus.state === "listening"
    || globalVoiceStatus.state === "submitting";
}

function globalVoiceGenerationValue(generation: number): string {
  if (!Number.isSafeInteger(generation) || generation <= 0) {
    throw new TypeError("Global voice generation is invalid.");
  }
  return String(generation);
}

function currentGlobalVoiceGeneration(): number | undefined {
  const recording = globalVoiceInputLease.snapshot();
  if (recording.state !== "idle") return recording.generation;
  if (globalVoiceActiveGeneration !== undefined) return globalVoiceActiveGeneration;
  return globalVoiceStatus.generation === "0" ? undefined : Number(globalVoiceStatus.generation);
}

function globalVoiceGenerationIsCurrent(generation: number): boolean {
  const recording = globalVoiceInputLease.snapshot();
  if (recording.state !== "idle") return recording.generation === generation;
  if (globalVoiceActiveGeneration !== undefined) return globalVoiceActiveGeneration === generation;
  return globalVoiceStatus.generation === globalVoiceGenerationValue(generation);
}

function failGlobalVoiceGeneration(
  generation: number,
  errorKind: DesktopGlobalVoiceErrorKind
): boolean {
  const recording = globalVoiceInputLease.snapshot();
  if (recording.state === "idle" || recording.generation !== generation
    || (globalVoiceActiveGeneration !== undefined && globalVoiceActiveGeneration !== generation)) return false;
  const generationValue = globalVoiceGenerationValue(generation);
  globalVoiceActiveGeneration = undefined;
  if (errorKind === "retryAudio" && recording.source === "hardware") {
    const capture = dedicatedHardwareSystemVoiceController?.captureForRetry(generation);
    if (capture) macShortcutVoicePasteTarget.retainHardware(generation, capture.runner, capture.target);
  }
  if (errorKind === "retryAudio" && !macShortcutVoicePasteTarget.hasTarget(generation)) {
    sendGlobalVoiceCommand({ type: "cancel", generation: generationValue });
    errorKind = "insertion";
  }
  if (errorKind !== "retryAudio") macShortcutVoicePasteTarget.retire(generation);
  if (globalVoiceCancellingGeneration === generation) globalVoiceCancellingGeneration = undefined;
  globalVoiceStartModes.delete(generation);
  if (globalVoiceCommitFence?.generation === generation) globalVoiceCommitFence.state = "consumed";
  globalVoiceRetry = { source: recording.source, failedGeneration: generation };
  if (globalVoiceShortcutPressLease?.recordingGeneration === generation) globalVoiceShortcutPressLease = undefined;
  if (globalVoiceHardwarePressLease?.recordingGeneration === generation) globalVoiceHardwarePressLease = undefined;
  if (recording.source === "hardware") retireDedicatedHardwareSystemVoice();
  setGlobalVoiceStatus({ state: "error", generation: generationValue, errorKind });
  acknowledgeGlobalVoiceInputStopped(generation);
  return true;
}

function markGlobalVoiceStopUncertain(generation: number): boolean {
  const recording = globalVoiceInputLease.snapshot();
  if (recording.state === "idle" || recording.generation !== generation) return false;
  globalVoiceActiveGeneration = undefined;
  macShortcutVoicePasteTarget.retire(generation);
  globalVoiceRetry = undefined;
  globalVoiceStartModes.delete(generation);
  if (globalVoiceCommitFence?.generation === generation) globalVoiceCommitFence.state = "consumed";
  if (globalVoiceShortcutPressLease?.recordingGeneration === generation) globalVoiceShortcutPressLease = undefined;
  if (globalVoiceHardwarePressLease?.recordingGeneration === generation) globalVoiceHardwarePressLease = undefined;
  if (recording.source === "hardware") retireDedicatedHardwareSystemVoice();
  setGlobalVoiceStatus({
    state: "error",
    generation: globalVoiceGenerationValue(generation),
    errorKind: "service"
  });
  return true;
}

function resetGlobalVoicePresentation(expectedGeneration?: number): boolean {
  const recording = globalVoiceInputLease.snapshot();
  const generation = expectedGeneration
    ?? (recording.state === "idle" ? currentGlobalVoiceGeneration() : recording.generation);
  if (generation !== undefined && !globalVoiceGenerationIsCurrent(generation)) return false;
  if (expectedGeneration !== undefined && generation === undefined) return false;
  if (globalVoiceStatus.state === "error" && globalVoiceStatus.errorKind === "retryAudio") {
    sendGlobalVoiceCommand({ type: "cancel", generation: globalVoiceStatus.generation });
  }

  if (generation === undefined) {
    macShortcutVoicePasteTarget.retire();
    globalVoiceActiveGeneration = undefined;
    globalVoiceRetry = undefined;
    globalVoiceCommitFence = undefined;
    globalVoiceCancellingGeneration = undefined;
    globalVoiceStartModes.clear();
    globalVoiceShortcutPressLease = undefined;
    globalVoiceHardwarePressLease = undefined;
    retireDedicatedHardwareSystemVoice();
    setGlobalVoiceStatus({ state: "idle", generation: "0" });
  } else {
    macShortcutVoicePasteTarget.retire(generation);
    const generationValue = globalVoiceGenerationValue(generation);
    if (globalVoiceActiveGeneration === generation) globalVoiceActiveGeneration = undefined;
    if (globalVoiceRetry?.failedGeneration === generation) globalVoiceRetry = undefined;
    if (globalVoiceCancellingGeneration === generation) globalVoiceCancellingGeneration = undefined;
    if (globalVoiceCommitFence?.generation === generation) globalVoiceCommitFence.state = "consumed";
    globalVoiceStartModes.delete(generation);
    if (globalVoiceShortcutPressLease?.recordingGeneration === generation) globalVoiceShortcutPressLease = undefined;
    if (globalVoiceHardwarePressLease?.recordingGeneration === generation) globalVoiceHardwarePressLease = undefined;
    retireDedicatedHardwareSystemVoice();
    acknowledgeGlobalVoiceInputStopped(generation);
    setGlobalVoiceStatus({ state: "idle", generation: generationValue });
  }
  const overlay = globalVoiceOverlayWindow;
  if (overlay !== undefined && !overlay.isDestroyed()) overlay.hide();
  return true;
}

function destroyGlobalVoiceOverlay(): void {
  const overlay = globalVoiceOverlayWindow;
  globalVoiceOverlayWindow = undefined;
  if (overlay !== undefined && !overlay.isDestroyed()) overlay.destroy();
}

function globalVoiceAccessibilitySnapshot(): { readonly status: "granted" | "denied" | "not-required" | "unknown" } {
  if (process.platform !== "darwin") return { status: "not-required" };
  try {
    return { status: systemPreferences.isTrustedAccessibilityClient(false) ? "granted" : "denied" };
  } catch {
    return { status: "unknown" };
  }
}

async function openGlobalVoiceAccessibilitySettings(): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  try {
    await shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility");
    return true;
  } catch {
    return false;
  }
}

async function globalVoiceInputMonitoringSnapshot(): Promise<{ readonly status: NativeVoiceInputMonitoringStatus }> {
  return { status: await globalVoiceNativeShortcut.inputMonitoringStatus() };
}

async function openGlobalVoiceInputMonitoringSettings(): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  const status = await globalVoiceNativeShortcut.inputMonitoringStatus(true);
  if (status === "granted") {
    void globalVoiceShortcutRecovery.request();
    return true;
  }
  try {
    await shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent");
    return true;
  } catch {
    return false;
  }
}

function runBoundedHostCommand(command: string, args: readonly string[]): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const child = spawn(command, [...args], { stdio: "ignore", windowsHide: true });
    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(value);
    };
    const timeout = setTimeout(() => {
      child.kill();
      finish(false);
    }, 2_500);
    timeout.unref();
    child.once("error", () => finish(false));
    child.once("exit", (code) => finish(code === 0));
  });
}

function createNativeSessionDragPreview(
  owner: BrowserWindow,
  request: DesktopSessionDragPreviewRequest
): NativeSessionDragPreviewWindow {
  const preview = new BrowserWindow({
    width: SESSION_DRAG_PREVIEW_SIZE.width,
    height: SESSION_DRAG_PREVIEW_SIZE.height,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    closable: false,
    focusable: false,
    hasShadow: false,
    skipTaskbar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      safeDialogs: true,
      spellcheck: false
    }
  });
  preview.setIgnoreMouseEvents(true, { forward: true });
  preview.setAlwaysOnTop(true, process.platform === "darwin" ? "floating" : "pop-up-menu");
  if (process.platform === "darwin") preview.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

  let ready = false;
  let showRequested = false;
  let cleaned = false;
  const ownerContents = owner.webContents;
  const cancelForOwnerLoss = (): void => { sessionDragPreviewCoordinator.endOwner(owner); };
  const markReady = (): void => {
    ready = true;
    if (showRequested && !preview.isDestroyed()) preview.showInactive();
  };
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    owner.removeListener("closed", cancelForOwnerLoss);
    ownerContents.removeListener("destroyed", cancelForOwnerLoss);
    ownerContents.removeListener("render-process-gone", cancelForOwnerLoss);
    ownerContents.removeListener("did-start-loading", cancelForOwnerLoss);
    if (!preview.webContents.isDestroyed()) preview.webContents.removeListener("did-finish-load", markReady);
  };
  owner.once("closed", cancelForOwnerLoss);
  ownerContents.once("destroyed", cancelForOwnerLoss);
  ownerContents.once("render-process-gone", cancelForOwnerLoss);
  ownerContents.once("did-start-loading", cancelForOwnerLoss);
  preview.webContents.once("did-finish-load", markReady);
  preview.once("closed", cleanup);

  const dataUrl = sessionDragPreviewDataUrl(request);
  preview.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  preview.webContents.on("will-navigate", (event, url) => {
    if (url !== dataUrl) event.preventDefault();
  });
  void preview.loadURL(dataUrl).catch(() => {
    if (!preview.isDestroyed()) preview.destroy();
  });

  return Object.freeze({
    isDestroyed: () => preview.isDestroyed(),
    setBounds: (bounds: DesktopRectangle) => {
      if (!preview.isDestroyed()) preview.setBounds(bounds, false);
    },
    showInactive: () => {
      showRequested = true;
      if (ready && !preview.isDestroyed()) preview.showInactive();
    },
    hide: () => {
      showRequested = false;
      if (!preview.isDestroyed() && preview.isVisible()) preview.hide();
    },
    destroy: () => {
      cleanup();
      if (preview.isDestroyed()) return;
      preview.hide();
      preview.setOpacity(0);
      preview.destroy();
    }
  });
}

function handleNativeSessionDragMouseUp(): void {
  const completion = sessionDragPreviewCoordinator.finishNativeRelease();
  if (completion?.kind !== "outside") return;
  const owner = completion.owner;
  if (owner.isDestroyed() || owner.webContents.isDestroyed()) return;
  const releaseOwnerCleanup = registerNativeSessionDragResultOwnerCleanup(owner);
  const open = (): Promise<{ readonly opened: true }> => openDroppedConversation(completion, owner, completion.point);
  sessionDragNativeResultFence.start({
    owner,
    gestureId: completion.gestureId,
    firstAttempt: open,
    retry: open,
    onClear: releaseOwnerCleanup
  });
}

function registerNativeSessionDragResultOwnerCleanup(owner: BrowserWindow): () => void {
  const contents = owner.webContents;
  let cleared = false;
  const clear = (): void => { sessionDragNativeResultFence.endOwner(owner); };
  const release = (): void => {
    if (cleared) return;
    cleared = true;
    owner.removeListener("closed", clear);
    contents.removeListener("destroyed", clear);
    contents.removeListener("render-process-gone", clear);
    contents.removeListener("did-start-loading", clear);
  };
  owner.once("closed", clear);
  contents.once("destroyed", clear);
  contents.once("render-process-gone", clear);
  contents.once("did-start-loading", clear);
  return release;
}

async function openSessionApplicationWindow(
  request: DesktopSessionWindowOpenRequest,
  source: BrowserWindow,
  dropPoint?: DesktopPoint
): Promise<{ readonly opened: true }> {
  if (!isDesktopSessionWindowOpenRequest(request)) throw new TypeError("Task window owner is invalid.");
  return openConversationApplicationWindow(request, source, dropPoint);
}

function openDroppedConversation(target: DesktopConversationDragTarget, source: BrowserWindow, point: DesktopPoint) {
  return "partnerWindow" in target ? openConversationApplicationWindow(target, source, point)
    : openSessionApplicationWindow({
        profileId: target.profileId,
        sessionId: target.sessionId,
        ...(target.messageEventId === undefined ? {} : { messageEventId: target.messageEventId }),
        ...(target.messageId === undefined ? {} : { messageId: target.messageId })
      }, source, point);
}

async function openConversationApplicationWindow(
  target: DesktopConversationDragTarget,
  source: BrowserWindow,
  dropPoint?: DesktopPoint
): Promise<{ readonly opened: true }> {
  if (!canShowDesktopWindow({
    quitting,
    channelQuitHandoffPending: desktopUpdateChannelQuitHandoffPending,
    nativeInstallQuitHandoffPending: desktopUpdateNativeInstallQuitHandoffPending,
    completeExitQuitHandoffPending: desktopCompleteExitQuitHandoffPending
  })) throw new Error("Conversation windows are unavailable while the application is exiting.");
  const partnerOwner = "partnerWindow" in target ? target.partnerWindow : undefined;
  // An explicit message position must open at that reply, even when a
  // window for the room is already reading a different thread.
  if (partnerOwner !== undefined && partnerOwner.messageLink === undefined) {
    for (const { window, owner } of partnerWindows.values()) {
      if (!window.isDestroyed() && owner.profileId === partnerOwner.profileId && owner.serverId === partnerOwner.serverId
        && owner.kind === partnerOwner.kind && owner.conversationId === partnerOwner.conversationId) {
        showWindowFromTray(window);
        return { opened: true };
      }
    }
  }
  const identity: DesktopUiWindowIdentity = "partnerWindow" in target
    ? { kind: "partner", owner: target.partnerWindow }
    : {
        kind: "session",
        id: target.sessionId,
        ...(target.messageEventId === undefined ? {} : { messageEventId: target.messageEventId }),
        ...(target.messageId === undefined ? {} : { messageId: target.messageId })
      };
  const allowsNavigation = (url: string): boolean => identity.kind === "partner"
    ? isAllowedPartnerWindowNavigation(url, identity.owner, navigationPolicy)
    : isAllowedSessionWindowNavigation(url, identity.id, navigationPolicy);

  const frameOptions = process.platform === "darwin"
    ? { titleBarStyle: "hidden" as const, trafficLightPosition: { x: 12, y: 16 } }
    : { frame: false };
  const initialBounds = conversationWindowInitialBounds(source, identity.kind, inspectorGeometry, SESSION_WINDOW_DEFAULT_GEOMETRY);
  const dropWorkArea = dropPoint === undefined ? undefined : screen.getDisplayNearestPoint(dropPoint).workArea;
  const dropBounds = dropPoint === undefined || dropWorkArea === undefined ? undefined : sessionWindowDropBounds({
    point: dropPoint,
    workArea: dropWorkArea,
    windowSize: initialBounds
  });
  const appearance = ordinaryWindowStartupAppearance();
  const window = new BrowserWindow({
    x: dropBounds?.x ?? initialBounds.x,
    y: dropBounds?.y ?? initialBounds.y,
    width: dropBounds?.width ?? initialBounds.width,
    height: dropBounds?.height ?? initialBounds.height,
    minWidth: Math.min(800, dropBounds?.width ?? 800),
    minHeight: Math.min(600, dropBounds?.height ?? 600),
    backgroundColor: appearance.backgroundColor,
    title: "Joko",
    autoHideMenuBar: true,
    show: false,
    ...activationClickBrowserWindowOptions(),
    ...frameOptions,
    webPreferences: {
      preload: join(sourceDirectory, "preload.cjs"),
      ...(appearance.additionalArguments === undefined ? {} : { additionalArguments: appearance.additionalArguments }),
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      safeDialogs: true,
      spellcheck: false,
      backgroundThrottling: false
    }
  });
  const windowContents = window.webContents;
  const attentionSourceId = windowContents.id;
  try {
    let containingDroppedWindow = false;
    const containDroppedWindow = (): void => {
      if (dropWorkArea === undefined || dropBounds === undefined || window.isDestroyed() || containingDroppedWindow) return;
      containingDroppedWindow = true;
      try {
        let realizedBounds = window.getBounds();
        const widthOverage = Math.max(0, realizedBounds.width - dropBounds.width);
        const heightOverage = Math.max(0, realizedBounds.height - dropBounds.height);
        if (widthOverage > 0 || heightOverage > 0) {
          const requestedWidth = Math.max(1, dropBounds.width - widthOverage);
          const requestedHeight = Math.max(1, dropBounds.height - heightOverage);
          const [minimumWidth = 1, minimumHeight = 1] = window.getMinimumSize();
          window.setMinimumSize(
            Math.min(minimumWidth, requestedWidth),
            Math.min(minimumHeight, requestedHeight)
          );
          window.setBounds({
            x: realizedBounds.x,
            y: realizedBounds.y,
            width: requestedWidth,
            height: requestedHeight
          }, false);
          realizedBounds = window.getBounds();
        }
        const containedBounds = clampWindowBoundsToWorkArea(realizedBounds, dropWorkArea);
        if (realizedBounds.width !== containedBounds.width || realizedBounds.height !== containedBounds.height) {
          window.setBounds(containedBounds, false);
        } else if (realizedBounds.x !== containedBounds.x || realizedBounds.y !== containedBounds.y) {
          window.setPosition(containedBounds.x, containedBounds.y, false);
        }
      } finally {
        containingDroppedWindow = false;
      }
    };
    containDroppedWindow();
    if (dropWorkArea !== undefined) window.on("resize", containDroppedWindow);
    if ("partnerWindow" in target) {
      const binding = { window, owner: Object.freeze({ ...target.partnerWindow }), lastFocus: 0 };
      partnerWindows.set(windowContents, binding);
      window.on("focus", () => { binding.lastFocus = ++conversationFocusOrder; });
    } else {
      sessionWindows.register(window, { profileId: target.profileId, sessionId: target.sessionId });
      window.on("focus", () => { taskWindowLastFocus.set(window, ++conversationFocusOrder); });
      windowContents.on("did-navigate", (_event, url) => {
        if (isAllowedSessionWindowNavigation(url, target.sessionId, navigationPolicy)) sessionMetadataFrames.set(windowContents, windowContents.mainFrame);
      });
      windowContents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
        if (isMainFrame && !isInPlace) sessionMetadataFrames.delete(windowContents);
      });
      windowContents.on("render-process-gone", () => { sessionMetadataFrames.delete(windowContents); });
    }
    bindNativeTrackpadForApplicationWindow(window);
    installDesktopNativeTaskStatusVisibilityLifecycle(window);
    window.webContents.setZoomFactor(currentWindowZoomFactor);
    let sessionUiLoadRecovery: Promise<void> | undefined;
    const beginSessionUiLoadRecovery = (initialFailure?: unknown): void => {
      if (sessionUiLoadRecovery !== undefined || window.isDestroyed() || quitting) return;
      const options = {
        unavailable: () => window.isDestroyed() || quitting,
        load: () => loadUi(window, identity),
        presentFailure: (error: unknown, attempt: number) => packagedSmoke
          ? Promise.resolve(attempt <= 2 ? "retry" as const : "close" as const)
          : presentDesktopWindowLoadFailure("session", error, attempt),
        close: () => {
          if (!window.isDestroyed()) window.destroy();
        }
      };
      const recovery = initialFailure === undefined
        ? loadDesktopWindowWithRecovery(options)
        : recoverDesktopWindowAfterFailure(options, initialFailure);
      const operation = recovery
        .then(() => undefined)
        .catch((error: unknown) => {
          process.stderr.write(`JOKO_DESKTOP_TASK_WINDOW_RECOVERY_FAILED ${safeSmokeError(error)}\n`);
        })
        .finally(() => {
          if (sessionUiLoadRecovery === operation) sessionUiLoadRecovery = undefined;
        });
      sessionUiLoadRecovery = operation;
    };
    window.webContents.on("did-start-loading", () => {
      stopGlobalVoiceShortcutCapture(window.webContents);
      releaseApplicationMenuShortcutRecording(window.webContents.id);
      releaseDesktopAttentionSource(attentionSourceId);
      clearDesktopNativeTaskStatusVisibility(window.webContents);
    });
    window.webContents.on("render-process-gone", (_event, details) => {
      stopGlobalVoiceShortcutCapture(window.webContents);
      releaseApplicationMenuShortcutRecording(window.webContents.id);
      releaseDesktopAttentionSource(attentionSourceId);
      clearDesktopNativeTaskStatusVisibility(window.webContents);
      if (!window.isDestroyed() && !quitting) {
        beginSessionUiLoadRecovery(desktopRendererLossError("session", details));
      }
    });
    window.webContents.on("will-prevent-unload", notifyDesktopQuitBlocked);
    installSelectionContextMenu(window, {
      platform: process.platform,
      systemLocale: () => applicationMenuLocale,
      buildMenu: (template) => Menu.buildFromTemplate([...template]),
      openExternal: openExternalSafely
    });
    window.webContents.setWindowOpenHandler(({ url, referrer }) => {
      if (referrer.url !== "" && !allowsNavigation(referrer.url)) return { action: "deny" };
      if (isSafeExternalUrl(url)) void openExternalSafely(url).catch(() => undefined);
      return { action: "deny" };
    });
    window.webContents.on("will-navigate", (event, url) => {
      if (!allowsNavigation(url)) {
        event.preventDefault();
        if (isSafeExternalUrl(url)) void openExternalSafely(url).catch(() => undefined);
      }
    });
    window.webContents.on("will-redirect", (event, url) => {
      if (!allowsNavigation(url)) event.preventDefault();
    });
    window.webContents.on("will-attach-webview", (event) => event.preventDefault());
    window.webContents.on("select-bluetooth-device", (event, _devices, callback) => {
      event.preventDefault();
      callback("");
    });
    window.webContents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
    window.once("ready-to-show", () => {
      if (window.isDestroyed()) return;
      window.show();
      containDroppedWindow();
      if (dropWorkArea !== undefined) {
        setImmediate(() => {
          containDroppedWindow();
          if (!window.isDestroyed()) window.off("resize", containDroppedWindow);
        });
      }
    });
    window.once("closed", () => {
      releaseDesktopAttentionSource(attentionSourceId);
      stopGlobalVoiceShortcutCapture(windowContents);
      releaseApplicationMenuShortcutRecording(attentionSourceId);
      sessionWindows.retire(window);
      partnerWindows.delete(windowContents);
      clearDesktopNativeTaskStatusVisibility(windowContents);
    });
    beginSessionUiLoadRecovery();
    return { opened: true };
  } catch (error) {
    sessionWindows.retire(window);
    partnerWindows.delete(windowContents);
    clearDesktopNativeTaskStatusVisibility(windowContents);
    if (!window.isDestroyed()) window.destroy();
    throw error;
  }
}

async function openExtensionApplicationWindow(
  owner: DesktopExtensionWindowOwner
): Promise<{ readonly focusedExisting: boolean }> {
  if (!isDesktopExtensionWindowOwner(owner)) throw new TypeError("Extension window owner is invalid.");
  const extensionId = owner.extensionId, key = desktopExtensionWindowKey(owner);
  const existing = extensionWindows.get(key);
  if (existing !== undefined && !existing.isDestroyed()) {
    showWindowFromTray(existing);
    return { focusedExisting: true };
  }
  if (existing !== undefined) {
    extensionWindows.delete(key);
    for (const [contents, existingOwner] of extensionWindowIdsByContents) {
      if (desktopExtensionWindowKey(existingOwner) === key) extensionWindowIdsByContents.delete(contents);
    }
    extensionWindowStates.delete(key);
  }
  if ([...extensionWindows.values()].filter((candidate) => !candidate.isDestroyed()).length >= MAXIMUM_EXTENSION_WINDOWS) {
    throw new Error("Extension window capacity reached.");
  }
  if (!canShowDesktopWindow({
    quitting,
    channelQuitHandoffPending: desktopUpdateChannelQuitHandoffPending,
    nativeInstallQuitHandoffPending: desktopUpdateNativeInstallQuitHandoffPending,
    completeExitQuitHandoffPending: desktopCompleteExitQuitHandoffPending
  })) throw new Error("Extension windows are unavailable while the application is exiting.");

  const frameOptions = process.platform === "darwin"
    ? { titleBarStyle: "hidden" as const, trafficLightPosition: { x: 12, y: 16 } }
    : { frame: false };
  const state = windowStateKeeper({
    defaultWidth: EXTENSION_WINDOW_DEFAULT_GEOMETRY.width,
    defaultHeight: EXTENSION_WINDOW_DEFAULT_GEOMETRY.height,
    file: extensionWindowStateFile(key)
  });
  const window = new BrowserWindow({
    x: state.x,
    y: state.y,
    width: state.width,
    height: state.height,
    minWidth: 640,
    minHeight: 480,
    backgroundColor: "#f2f2f2",
    title: "Joko",
    autoHideMenuBar: true,
    show: false,
    ...activationClickBrowserWindowOptions(),
    ...frameOptions,
    webPreferences: {
      preload: join(sourceDirectory, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      safeDialogs: true,
      spellcheck: false,
      backgroundThrottling: false
    }
  });
  const windowContents = window.webContents;
  const attentionSourceId = windowContents.id;
  extensionWindows.set(key, window);
  extensionWindowIdsByContents.set(windowContents, owner);
  extensionWindowStates.set(key, state);
  state.manage(window);
  windowContents.setZoomFactor(currentWindowZoomFactor);
  bindNativeTrackpadForApplicationWindow(window);

  let extensionUiLoadRecovery: Promise<void> | undefined;
  const beginExtensionUiLoadRecovery = (initialFailure?: unknown): void => {
    if (extensionUiLoadRecovery !== undefined || window.isDestroyed() || quitting) return;
    const options = {
      unavailable: () => window.isDestroyed() || quitting,
      load: () => loadUi(window, { kind: "extension", id: extensionId, profileId: owner.profileId, serverId: owner.serverId }),
      presentFailure: (error: unknown, attempt: number) =>
        presentDesktopWindowLoadFailure("extension", error, attempt),
      close: () => {
        if (!window.isDestroyed()) window.destroy();
      }
    };
    const recovery = initialFailure === undefined
      ? loadDesktopWindowWithRecovery(options)
      : recoverDesktopWindowAfterFailure(options, initialFailure);
    const operation = recovery
      .then(() => undefined)
      .catch((error: unknown) => {
        process.stderr.write(`JOKO_DESKTOP_EXTENSION_WINDOW_RECOVERY_FAILED ${safeSmokeError(error)}\n`);
      })
      .finally(() => {
        if (extensionUiLoadRecovery === operation) extensionUiLoadRecovery = undefined;
      });
    extensionUiLoadRecovery = operation;
  };
  windowContents.on("did-start-loading", () => {
    stopGlobalVoiceShortcutCapture(windowContents);
    releaseApplicationMenuShortcutRecording(windowContents.id);
    releaseDesktopAttentionSource(attentionSourceId);
    clearDesktopNativeTaskStatusVisibility(windowContents);
  });
  windowContents.on("render-process-gone", (_event, details) => {
    stopGlobalVoiceShortcutCapture(windowContents);
    releaseApplicationMenuShortcutRecording(windowContents.id);
    releaseDesktopAttentionSource(attentionSourceId);
    clearDesktopNativeTaskStatusVisibility(windowContents);
    if (!window.isDestroyed() && !quitting) {
      beginExtensionUiLoadRecovery(desktopRendererLossError("extension", details));
    }
  });
  windowContents.on("will-prevent-unload", notifyDesktopQuitBlocked);
  windowContents.setWindowOpenHandler(({ url, referrer }) => {
    if (referrer.url !== "" && !isAllowedExtensionWindowNavigation(referrer.url, owner, navigationPolicy)) return { action: "deny" };
    if (isSafeExternalUrl(url)) void openExternalSafely(url).catch(() => undefined);
    return { action: "deny" };
  });
  windowContents.on("will-navigate", (event, url) => {
    if (!isAllowedExtensionWindowNavigation(url, owner, navigationPolicy)) {
      event.preventDefault();
      if (isSafeExternalUrl(url)) void openExternalSafely(url).catch(() => undefined);
    }
  });
  windowContents.on("will-redirect", (event, url) => {
    if (!isAllowedExtensionWindowNavigation(url, owner, navigationPolicy)) event.preventDefault();
  });
  windowContents.on("will-attach-webview", (event) => event.preventDefault());
  windowContents.on("select-bluetooth-device", (event, _devices, callback) => {
    event.preventDefault();
    callback("");
  });
  windowContents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  window.once("ready-to-show", () => {
    if (!window.isDestroyed()) window.show();
  });
  window.once("closed", () => {
    releaseDesktopAttentionSource(attentionSourceId);
    stopGlobalVoiceShortcutCapture(windowContents);
    releaseApplicationMenuShortcutRecording(attentionSourceId);
    if (extensionWindows.get(key) === window) extensionWindows.delete(key);
    extensionWindowIdsByContents.delete(windowContents);
    extensionWindowStates.delete(key);
    clearDesktopNativeTaskStatusVisibility(windowContents);
  });
  beginExtensionUiLoadRecovery();
  return { focusedExisting: false };
}

async function loadRuntimeProcessMonitorUi(window: BrowserWindow): Promise<void> {
  if (navigationPolicy.developmentUrl !== undefined) {
    await window.loadURL(runtimeProcessMonitorEntryUrl(navigationPolicy.developmentUrl));
    return;
  }
  await verifyPackagedWebBundle(packagedEntryPath);
  await window.loadURL(runtimeProcessMonitorEntryUrl(DESKTOP_APP_ENTRY_URL));
}

function openRuntimeProcessMonitorWindow(
  owner: BrowserWindow,
  monitorOwner: DesktopRuntimeProcessMonitorOwner
): Promise<{ readonly version: 1; readonly focusedExisting: boolean }> {
  const operation = runtimeProcessMonitorOpenTail.then(() => openRuntimeProcessMonitorWindowNow(owner, monitorOwner));
  runtimeProcessMonitorOpenTail = operation.then(() => undefined, () => undefined);
  return operation;
}

async function openRuntimeProcessMonitorWindowNow(
  owner: BrowserWindow,
  monitorOwner: DesktopRuntimeProcessMonitorOwner
): Promise<{ readonly version: 1; readonly focusedExisting: boolean }> {
  const existing = runtimeProcessMonitorWindow;
  if (existing !== undefined) {
    if (!existing.isDestroyed() && runtimeProcessMonitorBroker.matchesOwner(owner.webContents, monitorOwner)) {
      showWindowFromTray(existing);
      return { version: 1, focusedExisting: true };
    }
    await destroyRuntimeProcessMonitorWindowAndWait(existing, false);
  }
  if (owner.isDestroyed() || owner.webContents.isDestroyed()) {
    throw new Error("Runtime process monitor owner retired during replacement.");
  }
  if (!canShowDesktopWindow({
    quitting,
    channelQuitHandoffPending: desktopUpdateChannelQuitHandoffPending,
    nativeInstallQuitHandoffPending: desktopUpdateNativeInstallQuitHandoffPending,
    completeExitQuitHandoffPending: desktopCompleteExitQuitHandoffPending
  })) throw new Error("Runtime process monitor is unavailable while the application is exiting.");

  const frameOptions = process.platform === "darwin"
    ? { titleBarStyle: "hidden" as const, trafficLightPosition: { x: 12, y: 16 } }
    : { frame: false };
  const state = windowStateKeeper({
    defaultWidth: RUNTIME_PROCESS_MONITOR_WINDOW_DEFAULT_GEOMETRY.width,
    defaultHeight: RUNTIME_PROCESS_MONITOR_WINDOW_DEFAULT_GEOMETRY.height,
    file: RUNTIME_PROCESS_MONITOR_WINDOW_STATE_FILE
  });
  const window = new BrowserWindow({
    x: state.x,
    y: state.y,
    width: state.width,
    height: state.height,
    minWidth: 380,
    minHeight: 320,
    backgroundColor: "#f2f2f2",
    title: runtimeProcessMonitorWindowTitle(),
    autoHideMenuBar: true,
    show: false,
    ...activationClickBrowserWindowOptions(),
    ...frameOptions,
    webPreferences: {
      preload: join(sourceDirectory, "runtime-process-monitor-preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      safeDialogs: true,
      spellcheck: false
    }
  });
  const monitorContents = window.webContents;
  runtimeProcessMonitorWindow = window;
  runtimeProcessMonitorOwnerWindow = owner;
  runtimeProcessMonitorFocusOwnerOnClose = true;
  runtimeProcessMonitorBroker.bind({
    owner: monitorOwner,
    ownerEndpoint: owner.webContents,
    monitorEndpoint: window.webContents
  });
  const releaseOwnerLifecycle = installRuntimeProcessMonitorOwnerLifecycle(owner, window);
  releaseRuntimeProcessMonitorOwnerLifecycle = releaseOwnerLifecycle;
  managedRuntimeProcessMonitorWindowState = state;
  state.manage(window);
  window.webContents.setZoomFactor(currentWindowZoomFactor);
  let runtimeUiLoadRecovery: Promise<"loaded" | "closed"> | undefined;
  const beginRuntimeUiLoadRecovery = (initialFailure?: unknown): Promise<"loaded" | "closed"> => {
    if (runtimeUiLoadRecovery !== undefined) return runtimeUiLoadRecovery;
    if (window.isDestroyed() || quitting) return Promise.resolve("closed");
    const options = {
      unavailable: () => window.isDestroyed() || quitting,
      load: () => loadRuntimeProcessMonitorUi(window),
      presentFailure: (error: unknown, attempt: number) => packagedSmoke
        ? Promise.resolve(attempt <= 2 ? "retry" as const : "close" as const)
        : presentDesktopWindowLoadFailure("runtime", error, attempt, owner),
      close: () => {
        if (!window.isDestroyed()) window.destroy();
      }
    };
    const recovery = initialFailure === undefined
      ? loadDesktopWindowWithRecovery(options)
      : recoverDesktopWindowAfterFailure(options, initialFailure);
    const operation = recovery.finally(() => {
      if (runtimeUiLoadRecovery === operation) runtimeUiLoadRecovery = undefined;
    });
    runtimeUiLoadRecovery = operation;
    return operation;
  };
  window.webContents.on("page-title-updated", (event) => {
    event.preventDefault();
    if (!window.isDestroyed()) window.setTitle(runtimeProcessMonitorWindowTitle());
  });
  window.webContents.on("will-prevent-unload", notifyDesktopQuitBlocked);
  window.webContents.on("render-process-gone", (_event, details) => {
    if (!shouldRecoverRuntimeProcessMonitorRenderer(
      runtimeProcessMonitorWindow,
      window,
      window.isDestroyed(),
      quitting
    )) return;
    runtimeProcessMonitorBroker.clearMonitorDocument(window.webContents);
    void beginRuntimeUiLoadRecovery(desktopRendererLossError("runtime", details)).catch((error: unknown) => {
      process.stderr.write(`JOKO_DESKTOP_RUNTIME_WINDOW_RECOVERY_FAILED ${safeSmokeError(error)}\n`);
    });
  });
  installSelectionContextMenu(window, {
    platform: process.platform,
    systemLocale: () => applicationMenuLocale,
    buildMenu: (template) => Menu.buildFromTemplate([...template]),
    openExternal: openExternalSafely
  });
  window.webContents.setWindowOpenHandler(({ url, referrer }) => {
    if (referrer.url !== "" && !isRuntimeProcessMonitorNavigation(referrer.url)) return { action: "deny" };
    if (isSafeExternalUrl(url)) void openExternalSafely(url).catch(() => undefined);
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event, url) => {
    if (isRuntimeProcessMonitorNavigation(url)) return;
    event.preventDefault();
    if (isSafeExternalUrl(url)) void openExternalSafely(url).catch(() => undefined);
  });
  window.webContents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) runtimeProcessMonitorBroker.clearMonitorDocument(window.webContents);
  });
  window.webContents.on("will-redirect", (event, url) => {
    if (!isRuntimeProcessMonitorNavigation(url)) event.preventDefault();
  });
  window.webContents.on("will-attach-webview", (event) => event.preventDefault());
  window.webContents.on("select-bluetooth-device", (event, _devices, callback) => {
    event.preventDefault();
    callback("");
  });
  window.webContents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  window.once("ready-to-show", () => {
    if (runtimeProcessMonitorWindow === window && !window.isDestroyed()) {
      window.show();
      window.focus();
    }
  });
  window.once("closed", () => {
    const wasCurrent = runtimeProcessMonitorWindow === window;
    const focusOwner = runtimeProcessMonitorFocusOwnerOnClose;
    const previousOwner = runtimeProcessMonitorOwnerWindow;
    releaseOwnerLifecycle();
    // BrowserWindow is no longer usable after `closed`; keep the endpoint
    // identity captured at construction so this listener cannot abort later
    // retirement observers by re-entering the destroyed native wrapper.
    runtimeProcessMonitorBroker.retireEndpoint(monitorContents);
    if (wasCurrent) {
      runtimeProcessMonitorFocusOwnerOnClose = false;
      runtimeProcessMonitorOwnerWindow = undefined;
      runtimeProcessMonitorWindow = undefined;
      if (releaseRuntimeProcessMonitorOwnerLifecycle === releaseOwnerLifecycle) {
        releaseRuntimeProcessMonitorOwnerLifecycle = undefined;
      }
    }
    if (managedRuntimeProcessMonitorWindowState === state) managedRuntimeProcessMonitorWindowState = undefined;
    if (wasCurrent && focusOwner && previousOwner !== undefined && !previousOwner.isDestroyed() && previousOwner.isVisible() &&
      !previousOwner.isMinimized() && !quitting) previousOwner.focus();
  });
  try {
    const result = await beginRuntimeUiLoadRecovery();
    if (result === "closed") throw new Error("Runtime resource usage was closed before it loaded.");
  } catch (error: unknown) {
    if (runtimeProcessMonitorWindow === window) destroyRuntimeProcessMonitorWindow(false);
    else if (!window.isDestroyed()) window.destroy();
    throw error;
  }
  return { version: 1, focusedExisting: false };
}

function installRuntimeProcessMonitorOwnerLifecycle(owner: BrowserWindow, monitor: BrowserWindow): () => void {
  const contents = owner.webContents;
  let released = false;
  const retire = (): void => {
    if (runtimeProcessMonitorOwnerWindow !== owner || runtimeProcessMonitorWindow !== monitor) return;
    destroyRuntimeProcessMonitorWindow(false);
  };
  const navigate = (_event: unknown, _url: string, isInPlace: boolean, isMainFrame: boolean): void => {
    if (isMainFrame && !isInPlace) retire();
  };
  const hide = (): void => {
    if (runtimeProcessMonitorOwnerWindow === owner && runtimeProcessMonitorWindow === monitor && !monitor.isDestroyed()) monitor.hide();
  };
  const restore = (): void => {
    if (runtimeProcessMonitorOwnerWindow === owner && runtimeProcessMonitorWindow === monitor && !monitor.isDestroyed() &&
      owner.isVisible() && !owner.isMinimized()) monitor.showInactive();
  };
  owner.once("closed", retire);
  owner.on("hide", hide);
  owner.on("minimize", hide);
  owner.on("show", restore);
  owner.on("restore", restore);
  contents.on("did-start-navigation", navigate);
  contents.once("render-process-gone", retire);
  contents.once("destroyed", retire);
  return () => {
    if (released) return;
    released = true;
    owner.removeListener("closed", retire);
    owner.removeListener("hide", hide);
    owner.removeListener("minimize", hide);
    owner.removeListener("show", restore);
    owner.removeListener("restore", restore);
    contents.removeListener("did-start-navigation", navigate);
    contents.removeListener("render-process-gone", retire);
    contents.removeListener("destroyed", retire);
  };
}

function runtimeProcessMonitorWindowTitle(): string {
  return desktopRuntimeResourceWindowTitle(applicationMenuLocale);
}

function isRuntimeProcessMonitorNavigation(value: string): boolean {
  return isAllowedRuntimeProcessMonitorNavigation(value, navigationPolicy);
}

function destroyRuntimeProcessMonitorWindow(focusOwner = false): void {
  finishRuntimeProcessMonitorWindowRetirement(beginRuntimeProcessMonitorWindowRetirement(focusOwner));
}

interface RetiredRuntimeProcessMonitorWindow {
  readonly window: BrowserWindow | undefined;
  readonly focusOwner: BrowserWindow | undefined;
  readonly rendererRetirement: RuntimeProcessMonitorRendererRetirement | undefined;
}

interface RuntimeProcessMonitorRendererRetirement {
  readonly contents: WebContents;
  readonly message: { readonly version: 1; readonly retirementOccurrence: string };
  readonly acknowledged: Promise<boolean>;
  readonly cancel: () => void;
}

function beginRuntimeProcessMonitorWindowRetirement(
  focusOwner = false,
  waitForRendererAcknowledgement = false
): RetiredRuntimeProcessMonitorWindow {
  const window = runtimeProcessMonitorWindow;
  const previousOwner = runtimeProcessMonitorOwnerWindow;
  runtimeProcessMonitorFocusOwnerOnClose = false;
  runtimeProcessMonitorWindow = undefined;
  runtimeProcessMonitorOwnerWindow = undefined;
  managedRuntimeProcessMonitorWindowState = undefined;
  const releaseOwnerLifecycle = releaseRuntimeProcessMonitorOwnerLifecycle;
  releaseRuntimeProcessMonitorOwnerLifecycle = undefined;
  releaseOwnerLifecycle?.();
  const retired = runtimeProcessMonitorBroker.retire();
  const retirementMessage = Object.freeze({ version: 1 as const, retirementOccurrence: randomUUID() });
  const rendererRetirement = waitForRendererAcknowledgement && window !== undefined && !window.isDestroyed() &&
    retired !== undefined && !window.webContents.isDestroyed()
    ? beginRuntimeProcessMonitorRendererRetirement(window.webContents, retirementMessage)
    : undefined;
  if (window !== undefined && !window.isDestroyed()) {
    if (retired !== undefined && !window.webContents.isDestroyed()) {
      try {
        window.webContents.send(DESKTOP_CHANNELS.runtimeProcessDiagnosticsRetired, retirementMessage);
      } catch {
        rendererRetirement?.cancel();
      }
    }
  }
  return Object.freeze({
    window,
    focusOwner: focusOwner ? previousOwner : undefined,
    rendererRetirement
  });
}

function finishRuntimeProcessMonitorWindowRetirement(retirement: RetiredRuntimeProcessMonitorWindow): void {
  destroyRetiredRuntimeProcessMonitorWindow(retirement);
  focusRetiredRuntimeProcessMonitorOwner(retirement);
}

function destroyRetiredRuntimeProcessMonitorWindow(retirement: RetiredRuntimeProcessMonitorWindow): void {
  const window = retirement.window;
  if (window !== undefined && !window.isDestroyed()) {
    // This remains an independent native top-level window. Its opener binding,
    // visibility and lifetime are enforced by the exact owner lifecycle above;
    // using an Electron native parent can deadlock Windows teardown during an
    // owner replacement or renderer recovery.
    window.destroy();
  }
}

function focusRetiredRuntimeProcessMonitorOwner(retirement: RetiredRuntimeProcessMonitorWindow): void {
  const focusOwner = retirement.focusOwner;
  if (focusOwner !== undefined && !focusOwner.isDestroyed() && focusOwner.isVisible() &&
    !focusOwner.isMinimized() && !quitting) {
    focusOwner.focus();
  }
}

async function destroyRuntimeProcessMonitorWindowAndWait(
  expectedWindow: BrowserWindow,
  focusOwner = false
): Promise<void> {
  const expectedContents = expectedWindow.webContents;
  const nativeRetirement = beginRuntimeProcessMonitorWindowRetirementObservation(
    expectedWindow,
    expectedContents
  );
  let retirement: RetiredRuntimeProcessMonitorWindow | undefined;
  let ipcDrainCount = 0;
  await retireRuntimeProcessMonitorForReplacement({
    retireAuthority: () => {
      if (runtimeProcessMonitorWindow === expectedWindow) {
        retirement = beginRuntimeProcessMonitorWindowRetirement(focusOwner, true);
      }
    },
    waitForRendererRetirement: async () => {
      if (retirement !== undefined) await waitForRuntimeProcessMonitorRendererRetirement(retirement);
    },
    drainRetiredIpc: async () => {
      ipcDrainCount += 1;
      await waitForRuntimeProcessMonitorIpcTurn();
      recordPackagedSmokeProgress(`runtime_process_monitor_retirement_ipc_drain_${ipcDrainCount}`);
    },
    destroyNativeWindow: () => {
      // BrowserWindow.destroy() synchronously owns teardown of its exact
      // WebContents. Calling WebContents.close() first and then destroying the
      // host window freezes Electron's Windows message pump between the two
      // retirement postconditions.
      if (retirement !== undefined) destroyRetiredRuntimeProcessMonitorWindow(retirement);
      else if (!expectedWindow.isDestroyed()) expectedWindow.destroy();
      recordPackagedSmokeProgress("runtime_process_monitor_native_destroy_requested");
    },
    waitForNativeRetirement: async () => {
      recordPackagedSmokeProgress("runtime_process_monitor_native_retirement_wait_started");
      await nativeRetirement.wait();
      recordPackagedSmokeProgress("runtime_process_monitor_native_retirement_observed");
    }
  });
  if (retirement !== undefined) focusRetiredRuntimeProcessMonitorOwner(retirement);
}

function waitForRuntimeProcessMonitorIpcTurn(): Promise<void> {
  return new Promise((resolvePromise) => setImmediate(resolvePromise));
}

function beginRuntimeProcessMonitorRendererRetirement(
  contents: WebContents,
  message: { readonly version: 1; readonly retirementOccurrence: string }
): RuntimeProcessMonitorRendererRetirement {
  const pending = runtimeProcessMonitorRetirementAcknowledgements.begin(contents, message.retirementOccurrence);
  return Object.freeze({
    contents,
    message,
    acknowledged: pending.acknowledged,
    cancel: pending.cancel
  });
}

async function waitForRuntimeProcessMonitorRendererRetirement(
  retirement: RetiredRuntimeProcessMonitorWindow
): Promise<void> {
  const rendererRetirement = retirement.rendererRetirement;
  if (rendererRetirement === undefined) return;
  const acknowledged = await new Promise<boolean>((resolvePromise) => {
    const timeout = setTimeout(() => resolvePromise(false), 1_000);
    void rendererRetirement.acknowledged.then((value) => {
      clearTimeout(timeout);
      resolvePromise(value);
    });
  });
  rendererRetirement.cancel();
  if (acknowledged) {
    recordPackagedSmokeProgress("runtime_process_monitor_renderer_retirement_acknowledged");
    return;
  }
  if (rendererRetirement.contents.isDestroyed()) {
    recordPackagedSmokeProgress("runtime_process_monitor_renderer_retirement_already_destroyed");
    return;
  }
  recordPackagedSmokeProgress("runtime_process_monitor_renderer_retirement_ack_timeout");
}

function beginRuntimeProcessMonitorWindowRetirementObservation(
  window: BrowserWindow,
  contents: WebContents
): { readonly wait: () => Promise<void> } {
  let windowRetired = window.isDestroyed();
  let contentsRetired = contents.isDestroyed();
  let settled = false;
  let timeout: NodeJS.Timeout | undefined;
  let resolveRetirement!: () => void;
  let rejectRetirement!: (error: Error) => void;
  const retirement = new Promise<void>((resolvePromise, rejectPromise) => {
    resolveRetirement = resolvePromise;
    rejectRetirement = rejectPromise;
  });
  const finish = (error?: Error): void => {
    if (settled) return;
    settled = true;
    if (timeout !== undefined) clearTimeout(timeout);
    window.removeListener("closed", closed);
    contents.removeListener("destroyed", destroyed);
    if (error === undefined) resolveRetirement(); else rejectRetirement(error);
  };
  const check = (): void => {
    if (windowRetired && contentsRetired) finish();
  };
  const closed = (): void => {
    windowRetired = true;
    recordPackagedSmokeProgress("runtime_process_monitor_native_window_closed_event");
    check();
  };
  const destroyed = (): void => {
    contentsRetired = true;
    recordPackagedSmokeProgress("runtime_process_monitor_web_contents_destroyed_event");
    check();
  };
  if (!windowRetired) window.once("closed", closed);
  if (!contentsRetired) contents.once("destroyed", destroyed);
  check();
  return Object.freeze({
    wait: () => {
      if (!settled && timeout === undefined) {
        timeout = setTimeout(() => finish(new Error(
          `Runtime process monitor did not finish retiring (windowDestroyed=${windowRetired}, contentsDestroyed=${contentsRetired}).`
        )), 5_000);
      }
      return retirement;
    }
  });
}

function hideRuntimeProcessMonitorWindow(window: BrowserWindow, focusOwner: boolean): void {
  if (runtimeProcessMonitorWindow !== window || window.isDestroyed()) return;
  const owner = runtimeProcessMonitorOwnerWindow;
  const shouldFocusOwner = focusOwner && owner !== undefined && !owner.isDestroyed() && owner.isVisible() &&
    !owner.isMinimized() && !quitting;
  window.hide();
  if (shouldFocusOwner && owner !== undefined) owner.focus();
}

function applicationWindows(): readonly BrowserWindow[] {
  return [
    ...(mainWindow === undefined || mainWindow.isDestroyed() ? [] : [mainWindow]),
    ...(runtimeProcessMonitorWindow === undefined || runtimeProcessMonitorWindow.isDestroyed()
      ? []
      : [runtimeProcessMonitorWindow]),
    ...[...sessionWindows.values()].filter((window) => !window.isDestroyed()),
    ...[...partnerWindows.values()].map(({ window }) => window).filter(window => !window.isDestroyed()),
    ...[...extensionWindows.values()].filter((window) => !window.isDestroyed())
  ];
}

function visibleSessionDragTargetBounds(): readonly DesktopRectangle[] {
  const windows = [
    ...applicationWindows(),
    ...liveInspectorWindows()
  ];
  return windows
    .filter((window) => window.isVisible() && !window.isMinimized())
    .map((window) => window.getBounds());
}

function initializeDesktopAttentionBadge(): void {
  if (!desktopAttentionBadgeSupported || desktopAttentionBadgeController !== undefined) return;
  desktopAttentionBadgeController = new DesktopAttentionBadgeController(createDesktopAttentionPresentation());
  desktopAttentionBadgeController.setForeground(isDesktopApplicationForeground());
}

function requireDesktopAttentionBadgeController(): DesktopAttentionBadgeController {
  if (!desktopAttentionBadgeSupported || desktopAttentionBadgeController === undefined) {
    throw new Error("Desktop attention badges are not supported on this system.");
  }
  return desktopAttentionBadgeController;
}

function releaseDesktopAttentionSource(sourceId: number): void {
  desktopAttentionBadgeController?.releaseSource(sourceId);
}

function isDesktopApplicationForeground(): boolean {
  return BrowserWindow.getAllWindows().some((window) => !window.isDestroyed() && window.isFocused());
}

function isProviderModelApplicationForeground(): boolean {
  return [
    mainWindow,
    ...liveInspectorWindows(),
    runtimeProcessMonitorWindow,
    ...sessionWindows.values(),
    ...[...partnerWindows.values()].map(({ window }) => window),
    ...extensionWindows.values()
  ].some((window) => window !== undefined && !window.isDestroyed() && window.isFocused());
}

function createDesktopAttentionPresentation(): DesktopAttentionPresentation {
  let windowsOverlay: NativeImage | undefined;
  const overlay = (): NativeImage => {
    windowsOverlay ??= nativeImage.createFromDataURL(
      `data:image/svg+xml;base64,${Buffer.from(WINDOWS_ATTENTION_OVERLAY_SVG, "utf8").toString("base64")}`
    );
    return windowsOverlay;
  };
  return {
    clear: () => {
      const observe = admitPackagedSmokeLateNativeCallback();
      if (observe) recordPackagedSmokeLateNativePhase("late_native_attention_clear_entered");
      if (process.platform === "darwin") {
        try {
          if (observe) recordPackagedSmokeLateNativePhase("late_native_attention_mac_badge_count_call_started");
          app.setBadgeCount(0);
          if (observe) recordPackagedSmokeLateNativePhase("late_native_attention_mac_badge_count_call_returned");
        } finally {
          if (observe) recordPackagedSmokeLateNativePhase("late_native_attention_mac_dock_badge_call_started");
          app.dock?.setBadge("");
          if (observe) recordPackagedSmokeLateNativePhase("late_native_attention_mac_dock_badge_call_returned");
        }
        return;
      }
      if (process.platform === "linux") {
        if (observe) recordPackagedSmokeLateNativePhase("late_native_attention_linux_badge_count_call_started");
        const cleared = app.setBadgeCount(0);
        if (observe) recordPackagedSmokeLateNativePhase("late_native_attention_linux_badge_count_call_returned");
        if (!cleared) throw new Error("Desktop attention badge could not be cleared.");
        return;
      }
      if (process.platform !== "win32") return;
      let failed = false;
      for (const window of applicationWindows()) {
        try {
          if (observe) recordPackagedSmokeLateNativePhase("late_native_attention_windows_overlay_icon_call_started");
          window.setOverlayIcon(null, "");
          if (observe) recordPackagedSmokeLateNativePhase("late_native_attention_windows_overlay_icon_call_returned");
          if (observe) recordPackagedSmokeLateNativePhase("late_native_attention_windows_flash_frame_call_started");
          window.flashFrame(false);
          if (observe) recordPackagedSmokeLateNativePhase("late_native_attention_windows_flash_frame_call_returned");
        } catch {
          failed = true;
        }
      }
      if (failed) throw new Error("Desktop attention presentation could not be cleared.");
    },
    show: (count, signal) => {
      if (process.platform === "darwin") {
        try {
          app.setBadgeCount(count);
        } finally {
          app.dock?.setBadge(String(count));
        }
        return;
      }
      if (process.platform === "linux") {
        if (!app.setBadgeCount(count)) throw new Error("Desktop attention badge could not be shown.");
        return;
      }
      if (process.platform !== "win32") return;
      const icon = overlay();
      if (icon.isEmpty()) throw new Error("Desktop attention overlay could not be created.");
      const description = count === 1 ? "1 task needs attention" : `${count} tasks need attention`;
      let failed = false;
      for (const window of applicationWindows()) {
        try {
          window.setOverlayIcon(icon, description);
          if (signal && !window.isFocused()) window.flashFrame(true);
        } catch {
          failed = true;
        }
      }
      if (failed) throw new Error("Desktop attention presentation could not be shown.");
    }
  };
}

async function resetDesktopApplicationLayout(initiatingContents: WebContents): Promise<void> {
  const targets: ManagedWindowGeometry[] = [];
  if (managedMainWindowState !== undefined) {
    if (mainWindow !== undefined && !mainWindow.isDestroyed()) {
      const geometry = inspectorGeometry.get(mainWindow);
      geometry?.reset();
      targets.push({ window: geometry?.persistenceView ?? mainWindow, state: managedMainWindowState, defaults: MAIN_WINDOW_DEFAULT_GEOMETRY });
    } else {
      resetDormantManagedWindowState(managedMainWindowState);
    }
  }
  for (const window of [...sessionWindows.values(), ...[...partnerWindows.values()].map(entry => entry.window)]) {
    if (!window.isDestroyed()) targets.push({ window, defaults: SESSION_WINDOW_DEFAULT_GEOMETRY });
  }
  for (const [windowKey, window] of extensionWindows) {
    const state = extensionWindowStates.get(windowKey);
    if (state === undefined) continue;
    if (window.isDestroyed()) resetDormantManagedWindowState(state);
    else targets.push({ window, state, defaults: EXTENSION_WINDOW_DEFAULT_GEOMETRY });
  }
  for (const { window, state } of inspectorWindows.values()) {
    if (!window.isDestroyed()) targets.push({ window, state, defaults: INSPECTOR_WINDOW_DEFAULT_GEOMETRY });
  }
  if (managedRuntimeProcessMonitorWindowState !== undefined) {
    if (runtimeProcessMonitorWindow !== undefined && !runtimeProcessMonitorWindow.isDestroyed()) {
      targets.push({
        window: runtimeProcessMonitorWindow,
        state: managedRuntimeProcessMonitorWindowState,
        defaults: RUNTIME_PROCESS_MONITOR_WINDOW_DEFAULT_GEOMETRY
      });
    } else {
      resetDormantManagedWindowState(managedRuntimeProcessMonitorWindowState);
    }
  }
  await resetManagedWindowGeometry(targets);

  const openExtensionStateFiles = new Set([...extensionWindows]
    .filter(([, window]) => !window.isDestroyed())
    .map(([windowKey]) => extensionWindowStateFile(windowKey)));
  const entries = await readdir(app.getPath("userData"), { withFileTypes: true }).catch(() => []);
  await Promise.all(entries.flatMap((entry) => entry.isFile() && entry.name.startsWith(EXTENSION_WINDOW_STATE_PREFIX) &&
      entry.name.endsWith(".json") && !openExtensionStateFiles.has(entry.name)
    ? [unlink(join(app.getPath("userData"), entry.name)).catch(() => undefined)]
    : []));
  if (liveInspectorWindows().length === 0) {
    await unlink(join(app.getPath("userData"), INSPECTOR_WINDOW_STATE_FILE)).catch(() => undefined);
  }
  if (mainWindow === undefined || mainWindow.isDestroyed()) {
    await unlink(join(app.getPath("userData"), MAIN_WINDOW_STATE_FILE)).catch(() => undefined);
  }
  if (runtimeProcessMonitorWindow === undefined || runtimeProcessMonitorWindow.isDestroyed()) {
    await unlink(join(app.getPath("userData"), RUNTIME_PROCESS_MONITOR_WINDOW_STATE_FILE)).catch(() => undefined);
  }

  broadcastWindowLayoutReset([
    ...(mainWindow === undefined ? [] : [mainWindow]),
    ...(runtimeProcessMonitorWindow === undefined ? [] : [runtimeProcessMonitorWindow]),
    ...sessionWindows.values(),
    ...[...partnerWindows.values()].map(({ window }) => window),
    ...extensionWindows.values(),
    ...liveInspectorWindows()
  ], initiatingContents);
}

function extensionWindowStateFile(windowKey: string): string {
  return `${EXTENSION_WINDOW_STATE_PREFIX}${createHash("sha256").update(windowKey).digest("hex").slice(0, 24)}.json`;
}

function destroySessionWindows(): void {
  const windows = [...sessionWindows.values(), ...[...partnerWindows.values()].map(entry => entry.window)];
  sessionWindows.clear();
  partnerWindows.clear();
  for (const window of windows) {
    if (!window.isDestroyed()) window.destroy();
  }
}

function registerPackagedAppProtocol(): void {
  if (navigationPolicy.developmentUrl !== undefined || protocol.isProtocolHandled(DESKTOP_APP_SCHEME)) return;
  protocol.handle(DESKTOP_APP_SCHEME, async (request) => {
    if (packagedSmoke && packagedSmokeFailNextMainDocumentRequest
      && request.method === "POST"
      && request.headers.get(PACKAGED_SMOKE_FAILED_DOCUMENT_HEADER) === "1"
      && isAllowedPrimaryWindowNavigation(request.url, navigationPolicy)) {
      packagedSmokeFailNextMainDocumentRequest = false;
      recordPackagedSmokeProgress("system_handoff_failed_document_request_injected");
      const resolveRequest = resolvePackagedSmokeFailedMainDocumentRequest;
      resolvePackagedSmokeFailedMainDocumentRequest = undefined;
      resolveRequest?.();
      return new Response(null, {
        status: 204,
        headers: { "cache-control": "no-store" }
      });
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method not allowed.", {
        status: 405,
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }
      });
    }
    const resourcePath = resolvePackagedAppResource(request.url, navigationPolicy);
    if (resourcePath === undefined) {
      return new Response("Not found.", {
        status: 404,
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }
      });
    }
    const observeMainEntry = externalPackagedE2e && request.method === "GET" && request.url === DESKTOP_APP_ENTRY_URL;
    if (observeMainEntry) recordPackagedSmokeProgress("main_window_entry_requested");
    const response = await net.fetch(pathToFileURL(resourcePath).href, { bypassCustomProtocolHandlers: true });
    if (observeMainEntry) {
      recordPackagedSmokeProgress(response.ok ? "main_window_entry_received" : "main_window_entry_failed");
    }
    return securePackagedAppScriptResponse(response, resourcePath);
  });
}

function registerDesktopDeepLinkProtocolClient(): void {
  if (packagedSmokeRequested) return;
  try {
    if (process.defaultApp && process.argv[1] !== undefined) {
      app.setAsDefaultProtocolClient(DESKTOP_DEEP_LINK_SCHEME, process.execPath, [resolve(process.argv[1])]);
      return;
    }
    app.setAsDefaultProtocolClient(DESKTOP_DEEP_LINK_SCHEME);
  } catch {
    // Packaged protocol metadata remains authoritative. A host that refuses
    // runtime registration must not prevent the application from starting.
  }
}

function captureMainWindowDocument(contents: WebContents, claim: string): string | undefined {
  const window = mainWindow;
  if (window === undefined || window.isDestroyed() || window.webContents !== contents || contents.isDestroyed()) {
    return undefined;
  }
  const capture = mainWindowDocuments.capture(contents, claim);
  if (capture.created) {
    reconcileManagedDocumentWatches();
    inspectorGeometry.get(window)?.setWidth(0);
    if (capture.retired !== undefined) {
      desktopSetupAppearance.retire(capture.retired.occurrence);
      desktopCodeHostLogin.retire(capture.retired.occurrence);
      desktopNotifications.retireOwner(capture.retired.endpoint, capture.retired.occurrence);
      releaseDesktopAttentionSource(capture.retired.endpoint.id);
    }
    desktopDeepLinkDelivery.resetRenderer();
    desktopTaskSharingInvitations.resetDocument();
  }
  if (dedicatedHardwareCatalogOwner?.contents !== contents ||
      dedicatedHardwareCatalogOwner.documentOccurrence !== capture.current.occurrence) {
    if (dedicatedHardwareCatalogOwner !== undefined) {
      dedicatedHardwareController?.retireOwner(dedicatedHardwareCatalogOwner);
    }
    dedicatedHardwareCatalogOwner = Object.freeze({ contents, documentOccurrence: capture.current.occurrence });
    dedicatedHardwarePrimaryVisible = false;
  }
  refreshDedicatedHardwarePrimaryVisibility(window);
  return capture.current.occurrence;
}

function retireMainWindowDocument(window: BrowserWindow, contents: WebContents, deferNativeCleanup = false): void {
  // The captured endpoint remains exact after BrowserWindow.closed, when
  // Electron's webContents getter itself throws Object has been destroyed.
  if (mainWindow !== window || mainWindowContentsByWindow.get(window) !== contents) return;
  recordPackagedSmokeNativeCleanup("main_document_prewarm_cancel_started");
  desktopRemoteDesktopViewerPrewarm.cancel();
  recordPackagedSmokeNativeCleanup("main_document_prewarm_cancel_completed");
  recordPackagedSmokeNativeCleanup("main_document_viewers_retire_started");
  desktopRemoteDesktopViewers.retireSource(contents, deferNativeCleanup);
  recordPackagedSmokeNativeCleanup("main_document_viewers_retire_completed");
  recordPackagedSmokeNativeCleanup("main_document_authority_retire_started");
  const retired = mainWindowDocuments.retire(contents);
  if (retired) retireManagedDocumentWatches();
  if (retired) desktopSetupAppearance.retire(retired.occurrence);
  recordPackagedSmokeNativeCleanup("main_document_authority_retire_completed");
  if (retired !== undefined) {
    if (desktopRegionCaptureOwner?.documentOccurrence === retired.occurrence) {
      desktopRegionCaptureOwner = undefined;
      desktopRegionCapture?.closeDetached();
    }
    desktopCodeHostLogin.retire(retired.occurrence);
    recordPackagedSmokeNativeCleanup("main_document_notifications_retire_started");
    desktopNotifications.retireOwner(retired.endpoint, retired.occurrence);
    recordPackagedSmokeNativeCleanup("main_document_notifications_retire_completed");
    recordPackagedSmokeNativeCleanup("main_document_hardware_catalog_retire_started");
    retireDedicatedHardwareCatalogOwner(retired.endpoint, retired.occurrence);
    recordPackagedSmokeNativeCleanup("main_document_hardware_catalog_retire_completed");
  }
  recordPackagedSmokeNativeCleanup("main_document_deep_link_reset_started");
  desktopDeepLinkDelivery.resetRenderer();
  recordPackagedSmokeNativeCleanup("main_document_deep_link_reset_completed");
  recordPackagedSmokeNativeCleanup("main_document_invitation_reset_started");
  desktopTaskSharingInvitations.resetDocument();
  recordPackagedSmokeNativeCleanup("main_document_invitation_reset_completed");
}

function handleDesktopDeepLinkUrl(value: unknown): boolean {
  const intent = parseDesktopDeepLink(value);
  if (intent === undefined) return false;
  handleDesktopInboundOpenIntent(intent);
  return true;
}

function handleDesktopInboundOpenIntent(
  intent: DesktopInboundOpenIntent,
  source?: DesktopOpenIntentIngressSource
): void {
  if (app.isReady()) showMainWindow();
  if (intent.kind === "taskShareInvitation") {
    desktopInboundOpenIntentFence.begin(intent);
    desktopDeepLinkDelivery.retirePendingForNewNavigation();
    const delivery = desktopTaskSharingInvitations.offer(intent.invitation);
    const window = mainWindow;
    if (delivery && window && !window.isDestroyed() && !window.webContents.isDestroyed()
      && mainWindowDocuments.isCurrent(window.webContents, delivery.documentOccurrence)) {
      try { window.webContents.send(DESKTOP_CHANNELS.taskSharingInvitationDeliver, delivery); }
      catch { /* The next exact Main Document can reclaim the pending invitation. */ }
    }
    return;
  }
  if (intent.kind !== "focus") desktopTaskSharingInvitations.retirePending();
  const packagedSmokeSecondInstance = source === undefined
    ? false
    : observePackagedSmokeDesktopOpenIntent(intent, source);
  const claim = desktopInboundOpenIntentFence.begin(intent);
  if (claim === undefined) return;
  desktopDeepLinkDelivery.retirePendingForNewNavigation();
  void materializeDesktopDeepLinkNavigation(claim.intent, readRegularFileSnapshot).then((navigation) => {
    if (!desktopInboundOpenIntentFence.isCurrent(claim)) return;
    deliverDesktopDeepLinkNavigation(navigation, packagedSmokeSecondInstance
      ? bindPackagedSmokeSecondInstanceDelivery
      : undefined);
  });
}

function deliverDesktopDeepLinkNavigation(
  navigation: DesktopDeepLinkNavigation,
  observeOffer?: (offer: DesktopDeepLinkOffer) => void
): void {
  const offer = desktopDeepLinkDelivery.offerWithOccurrence(navigation);
  observeOffer?.(offer);
  const claim = offer.delivery;
  if (packagedSmokeSecondInstanceAwaitingAcknowledgement) {
    recordPackagedSmokeProgress(claim === undefined
      ? "system_handoff_second_instance_delivery_not_ready"
      : "system_handoff_second_instance_delivery_ready");
  }
  if (claim === undefined) return;
  if (sendDesktopDeepLinkNavigation(claim)) {
    if (packagedSmokeSecondInstanceAwaitingAcknowledgement) {
      recordPackagedSmokeProgress("system_handoff_second_instance_delivery_sent");
    }
    return;
  }
  if (packagedSmokeSecondInstanceAwaitingAcknowledgement) {
    recordPackagedSmokeProgress("system_handoff_second_instance_delivery_send_failed");
  }
}

function bindPackagedSmokeSecondInstanceDelivery(offer: DesktopDeepLinkOffer): void {
  if (!packagedSmokeSecondInstanceAwaitingAcknowledgement) return;
  packagedSmokeSecondInstanceDelivery = Object.freeze({
    deliveryOccurrence: offer.deliveryOccurrence,
    ...(offer.delivery === undefined ? {} : { documentOccurrence: offer.delivery.documentOccurrence })
  });
}

function sendDesktopDeepLinkNavigation(claim: DesktopDeepLinkDelivery): boolean {
  const window = mainWindow;
  if (window === undefined || window.isDestroyed() || window.webContents.isDestroyed()) {
    return false;
  }
  if (!mainWindowDocuments.isCurrent(window.webContents, claim.documentOccurrence)) return false;
  try {
    window.webContents.send(DESKTOP_CHANNELS.deepLinkNavigate, claim);
    return true;
  } catch {
    return false;
  }
}

function canRevealApplicationWindow(): boolean {
  return startupUpdatePresentation === undefined && updatePresentationAllowsShow?.() !== false && canShowDesktopWindow({
    quitting,
    channelQuitHandoffPending: desktopUpdateChannelQuitHandoffPending,
    nativeInstallQuitHandoffPending: desktopUpdateNativeInstallQuitHandoffPending,
    completeExitQuitHandoffPending: desktopCompleteExitQuitHandoffPending
  });
}

function showMainWindow(): boolean {
  if (!canRevealApplicationWindow()) return false;
  mainWindowCloseController?.cancelPending();
  if (mainWindow === undefined || mainWindow.isDestroyed()) createWindow();
  if (mainWindow === undefined || mainWindow.isDestroyed()) return false;
  showWindowFromTray(mainWindow);
  promoteExternalWindowActivation(process.platform, app, mainWindow);
  return true;
}

function showCurrentMainWindowOwner(owner: WebContents): boolean {
  if (owner !== mainWindow?.webContents || owner.isDestroyed()) return false;
  return showMainWindow() && owner === mainWindow?.webContents && !owner.isDestroyed();
}

function installInspectorWindowSecurity(childWindow: BrowserWindow, owner: BrowserWindow, frameName: string): void {
  // The keeper owns a single native window and removes its listeners on close.
  const state = loadInspectorWindowState();
  state.manage(childWindow);
  const occurrence = randomUUID();
  const lifecycle = new InspectorWindowLifecycle({
    owner,
    child: childWindow,
    isCurrent: (candidateOwner, candidateChild) =>
      mainWindow === candidateOwner &&
      inspectorWindows.get(candidateChild)?.owner === candidateOwner &&
      inspectorWindows.get(candidateChild)?.occurrence === occurrence,
    retire: (_candidateOwner, candidateChild) => retireInspectorWindow(candidateChild)
  });
  const entry: InspectorWindowEntry = { window: childWindow, owner, occurrence, lifecycle, frameName, state, closing: false };
  inspectorWindows.set(childWindow, entry);
  syncFirstInspectorWindow();
  childWindow.webContents.setZoomFactor(currentWindowZoomFactor);
  bindNativeTrackpadForApplicationWindow(childWindow, {
    bootstrapBaseUrl: () => owner.webContents.getURL(),
    isCurrent: () => !owner.isDestroyed() && !entry.closing && lifecycle.owns(owner, childWindow)
      && childWindow.webContents.getURL() === INSPECTOR_WINDOW_URL && trustedApplicationWindowForContents(owner.webContents) === owner
  });

  installSelectionContextMenu(childWindow, {
    platform: process.platform,
    systemLocale: () => applicationMenuLocale,
    buildMenu: (template) => Menu.buildFromTemplate([...template]),
    openExternal: openExternalSafely
  });

  // The child hosts only DOM owned by the main renderer's React portal. It
  // must never become a second application renderer or navigation surface.
  childWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  childWindow.webContents.on("will-prevent-unload", notifyDesktopQuitBlocked);
  childWindow.on("close", event => {
    if (!quitting && !entry.closing && frameName !== INSPECTOR_WINDOW_FRAME_NAME && lifecycle.owns(owner, childWindow)) {
      event.preventDefault();
      childWindow.webContents.send(DESKTOP_CHANNELS.inspectorWindowCloseRequested);
      return;
    }
    lifecycle.markUserClosing(childWindow);
    if (!quitting) lifecycle.returnFocusBeforeClose(childWindow);
  });
  childWindow.webContents.on("render-process-gone", () => {
    if (lifecycle.markChildFailed(childWindow) === true) {
      setImmediate(() => {
        if (childWindow.isDestroyed()) return;
        recordPackagedSmokeProgress("inspector_child_failure_native_destroy_started");
        childWindow.destroy();
        recordPackagedSmokeProgress("inspector_child_failure_native_destroy_returned");
      });
    }
  });
  childWindow.webContents.on("will-navigate", (event) => event.preventDefault());
  childWindow.webContents.on("will-redirect", (event) => event.preventDefault());
  childWindow.webContents.on("will-attach-webview", (event) => event.preventDefault());
  childWindow.webContents.on("select-bluetooth-device", (event, _devices, callback) => {
    event.preventDefault();
    callback("");
  });
  childWindow.webContents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  childWindow.once("closed", () => {
    const decision = lifecycle.closeDecision(childWindow);
    if (decision === undefined) return;
    if (inspectorWindows.get(childWindow) !== entry) return;
    inspectorWindows.delete(childWindow);
    syncFirstInspectorWindow();
    const notifyOwner = owner.webContents;
    if (notifyOwner === undefined || notifyOwner.isDestroyed() || notifyOwner !== owner.webContents || mainWindow !== owner) return;
    if (decision.notifyOwner && decision.reason !== undefined && !quitting) {
      try {
        notifyOwner.send(DESKTOP_CHANNELS.inspectorWindowClosed, Object.freeze({ occurrence, reason: decision.reason }));
      } catch { /* The owner retired after validation. */ }
    }
  });
}

function destroyInspectorWindow(expectedWindow?: BrowserWindow): void {
  const windows = expectedWindow === undefined ? [...inspectorWindows.keys()] : [expectedWindow];
  for (const child of windows) {
    if (!inspectorWindows.delete(child)) continue;
    syncFirstInspectorWindow();
    if (!child.isDestroyed()) child.destroy();
  }
}

function retireInspectorWindow(expectedWindow: BrowserWindow): void {
  if (!inspectorWindows.delete(expectedWindow)) return;
  syncFirstInspectorWindow();
  recordPackagedSmokeProgress("inspector_passive_retirement_fenced");
  // Destroying a window.open guest synchronously from did-start-navigation can
  // cancel the owner's own navigation. Fence the occurrence immediately, then
  // let Chromium finish dispatching the navigation before retiring the guest.
  setImmediate(() => {
    recordPackagedSmokeProgress("inspector_passive_retirement_native_state_check_started");
    const alreadyDestroyed = expectedWindow.isDestroyed();
    recordPackagedSmokeProgress(alreadyDestroyed
      ? "inspector_passive_retirement_native_already_destroyed"
      : "inspector_passive_retirement_native_destroy_started");
    if (!alreadyDestroyed) {
      expectedWindow.destroy();
      recordPackagedSmokeProgress("inspector_passive_retirement_native_destroy_returned");
    }
  });
}

function ensureTray(icon?: NativeImage): void {
  if (packagedSmoke && !packagedSmokeTrayVerificationActive) return;
  if (tray?.isDestroyed() === true) {
    tray = undefined;
    trayContextMenu = undefined;
  }
  if (icon !== undefined && !icon.isEmpty()) {
    runtimeTrayIcon = resizeTrayIcon(icon);
    if (tray !== undefined) {
      tray.setImage(runtimeTrayIcon);
      return;
    }
  }
  if (tray !== undefined || trayInitialization !== undefined || !app.isReady() || quitting) return;
  trayInitialization = initializeTray()
    .catch(() => {
      process.stderr.write("JOKO_DESKTOP_TRAY_INITIALIZATION_FAILED\n");
    })
    .finally(() => {
      trayInitialization = undefined;
    });
}

async function ensureTrayAvailable(): Promise<boolean> {
  ensureTray();
  const initialization = trayInitialization;
  if (initialization !== undefined) await initialization;
  return tray !== undefined && !tray.isDestroyed();
}

async function closeWindowToTray(window: BrowserWindow, isCurrent: () => boolean = () => true): Promise<void> {
  const result = await hideWindowToAvailableTray(window, ensureTrayAvailable, isCurrent);
  if (result === "unavailable") {
    if (!window.isDestroyed() && isCurrent()) {
      window.show();
      window.focus();
      void dialog.showMessageBox(window, {
        type: "error",
        ...desktopCloseToTrayFailureLabels(applicationMenuLocale)
      });
    }
  }
}

async function initializeTray(): Promise<void> {
  let fallbackIcon: NativeImage | undefined;
  if (runtimeTrayIcon === undefined) {
    try {
      fallbackIcon = await app.getFileIcon(process.execPath, { size: "small" });
    } catch {
      // The renderer will provide the themed Joko icon as soon as its SVG is loaded.
    }
  }
  if (quitting || tray !== undefined) return;
  const icon = runtimeTrayIcon ?? (fallbackIcon === undefined || fallbackIcon.isEmpty()
    ? undefined
    : resizeTrayIcon(fallbackIcon));
  if (icon === undefined || icon.isEmpty()) {
    process.stderr.write("JOKO_DESKTOP_TRAY_ICON_UNAVAILABLE\n");
    return;
  }
  createTray(icon);
}

function resizeTrayIcon(icon: NativeImage): NativeImage {
  const traySize = process.platform === "darwin" ? 20 : 32;
  return icon.resize({ width: traySize, height: traySize, quality: "best" });
}

function createTray(icon: NativeImage): void {
  const candidate = new Tray(icon);
  try {
    candidate.setToolTip("Joko");
    if (process.platform === "win32") {
      candidate.on("mouse-enter", (_event, point) => {
        if (tray === candidate && !candidate.isDestroyed()) quotaTray?.hover(candidate.getBounds(), point);
      });
      candidate.on("mouse-leave", () => { if (tray === candidate) quotaTray?.leave(); });
    }
    candidate.on("click", () => {
      if (tray !== candidate) return;
      if (process.platform === "linux" && quotaTray?.enabled) { quotaTray.toggle(); return; }
      quotaTray?.dismiss();
      showMainWindow();
    });
    if (usesJavaScriptTrayMenuPopup(process.platform)) {
      candidate.on("right-click", () => { quotaTray?.dismiss(); openTrayContextMenu(); });
    }
    tray = candidate;
    refreshTrayContextMenu();
  } catch (error) {
    if (tray === candidate) tray = undefined;
    trayContextMenu = undefined;
    try {
      candidate.destroy();
    } catch {
      // A partially initialized native tray may already have been destroyed.
    }
    throw error;
  }
}

function refreshTrayContextMenu(): void {
  if (tray === undefined || tray.isDestroyed()) return;
  const menu = buildTrayContextMenu();
  trayContextMenu = menu;
  if (!usesJavaScriptTrayMenuPopup(process.platform)) tray.setContextMenu(menu);
}

function buildTrayContextMenu(): Menu {
  const labels = resolveDesktopTrayMenuLabels(
    applicationMenuLocale,
    managedOrchestratorStatus.state !== "disabled" || managedOrchestratorRuntime !== undefined
  );
  const remoteDesktopLabels = resolveDesktopRemoteDesktopTrayLabels(applicationMenuLocale);
  const remoteDesktopEnabled = desktopRemoteDesktopSettings?.get().enabled ?? false;
  const remoteDesktopState = desktopRemoteDesktopHost?.state;
  const template: Electron.MenuItemConstructorOptions[] = [
    { label: labels.open, click: () => { quotaTray?.dismiss(); showMainWindow(); } },
    ...(process.platform === "linux" && desktopMenuBar?.state().enabled && quotaTray?.enabled ? [{
      label: applicationMenuLocale === "zh-CN" ? "额度与用量" : "Quotas and usage", click: () => quotaTray?.toggle()
    }] : []),
    ...(macScreenGuardMenu ? [macScreenGuardMenu()] : []),
    { type: "separator" },
    {
      label: remoteDesktopLabels.allow,
      type: "checkbox",
      checked: remoteDesktopEnabled,
      enabled: desktopRemoteDesktopSettings !== undefined,
      click: (item) => {
        void setDesktopRemoteDesktopEnabled(item.checked).catch(() => {
          void dialog.showMessageBox({
            type: "error",
            ...resolveDesktopRemoteDesktopTrayFailureLabels(applicationMenuLocale),
            noLink: true
          });
        });
      }
    },
    ...(remoteDesktopState === undefined ? [] : [
      {
        label: remoteDesktopState.controlling
          ? remoteDesktopLabels.controlling
          : remoteDesktopLabels.viewing,
        enabled: false
      },
      {
        label: remoteDesktopLabels.disconnect,
        click: () => {
          desktopRemoteDesktopHost?.disconnect();
          refreshTrayContextMenu();
          void broadcastDesktopRemoteDesktopSnapshot();
        }
      }
    ] satisfies Electron.MenuItemConstructorOptions[]),
    { type: "separator" },
    {
      label: labels.quit,
      click: process.platform === "win32" ? () => {
        void requestWindowsTrayQuit().catch(() => {
          process.stderr.write("JOKO_DESKTOP_TRAY_QUIT_CONFIRMATION_FAILED\n");
        });
      } : () => app.quit()
    }
  ];
  return Menu.buildFromTemplate(template);
}

function openTrayContextMenu(): void {
  popUpDesktopTrayMenu<Menu>({
    tray,
    menu: trayContextMenu,
    buildMenu: buildTrayContextMenu,
    retainMenu: (menu) => { trayContextMenu = menu; },
    retainActiveMenu: (menu) => { activeTrayContextMenus.add(menu); },
    releaseActiveMenu: (menu) => { activeTrayContextMenus.delete(menu); },
    onUnavailable: (reason) => {
      process.stderr.write(`JOKO_DESKTOP_TRAY_MENU_UNAVAILABLE ${reason}\n`);
    },
    onError: () => {
      process.stderr.write("JOKO_DESKTOP_TRAY_MENU_POPUP_FAILED\n");
    }
  });
}

function trayIconFromDataUrl(value: unknown): NativeImage {
  if (typeof value !== "string" || value.length > MAXIMUM_TRAY_ICON_DATA_URL_LENGTH ||
    !value.startsWith(TRAY_ICON_DATA_URL_PREFIX)) {
    throw new TypeError("Desktop tray icon must be a bounded PNG data URL.");
  }
  const encoded = value.slice(TRAY_ICON_DATA_URL_PREFIX.length);
  if (encoded.length === 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(encoded)) {
    throw new TypeError("Desktop tray icon must contain valid base64 data.");
  }
  const png = Buffer.from(encoded, "base64");
  if (png.byteLength < 24 || png.subarray(0, 8).toString("hex") !== PNG_SIGNATURE_HEX ||
    png.readUInt32BE(8) !== 13 || png.subarray(12, 16).toString("ascii") !== "IHDR" ||
    png.readUInt32BE(16) !== EXPECTED_TRAY_ICON_SIZE || png.readUInt32BE(20) !== EXPECTED_TRAY_ICON_SIZE) {
    throw new TypeError(`Desktop tray icon must be a ${EXPECTED_TRAY_ICON_SIZE}x${EXPECTED_TRAY_ICON_SIZE} PNG.`);
  }
  const icon = nativeImage.createFromBuffer(png);
  const size = icon.getSize();
  if (icon.isEmpty() || size.width !== EXPECTED_TRAY_ICON_SIZE || size.height !== EXPECTED_TRAY_ICON_SIZE) {
    throw new TypeError(`Desktop tray icon must decode to ${EXPECTED_TRAY_ICON_SIZE}x${EXPECTED_TRAY_ICON_SIZE} pixels.`);
  }
  return icon;
}

function installDesktopApplicationMenu(): void {
  const { configuration, ready } = applicationMenuConfigurationState.snapshot();
  installMacApplicationMenu(process.platform, {
    buildFromTemplate: (template) => Menu.buildFromTemplate(template),
    setApplicationMenu: (menu) => Menu.setApplicationMenu(menu)
  }, applicationMenuLocale, app.isPackaged, {
    ...configuration,
    shortcutRecording: configuration.shortcutRecording || !ready,
    onCommand: dispatchApplicationMenuCommand,
    screenGuardMenu: macScreenGuardMenu?.(),
    roleLabel: nativeMenuRoleLabel,
    openPerformanceRecording: () => {
      const window = BrowserWindow.getFocusedWindow();
      if (window && trustedApplicationWindowForContents(window.webContents) === window) {
        window.webContents.send("joko:performance-recording:open");
      }
    }
  });
}

function resetMainApplicationMenuState(contents: WebContents): void {
  const transition = applicationMenuShortcutRecordingLeases.set(contents.id, false);
  let menuChanged = applicationMenuConfigurationState.resetForRendererLoad();
  const result = applicationMenuConfigurationState.apply({ shortcutRecording: transition.active });
  menuChanged = menuChanged || result.menuChanged;
  if (menuChanged) installDesktopApplicationMenu();
  if (transition.active) {
    // Binding.clear() runs before this reset. Re-establish the process-wide
    // suspension when another renderer still owns a recording lease so the
    // next preference sync cannot physically register and swallow that key.
    void suspendShortcutsForRecording(GLOBAL_VOICE_APPLICATION_SHORTCUT_RECORDING_SUSPENSION);
  } else if (transition.wasActive) {
    void restoreShortcutsAfterRecording(GLOBAL_VOICE_APPLICATION_SHORTCUT_RECORDING_SUSPENSION);
  }
  if (globalVoiceShortcutCaptureSubscriptions.recording()) {
    // The main renderer lifecycle clear also drops suspension ownership. A
    // surviving task-window capture must retain its independent native lease.
    void suspendShortcutsForRecording(GLOBAL_VOICE_NATIVE_CAPTURE_SUSPENSION);
  }
}

function releaseApplicationMenuShortcutRecording(ownerId: number): void {
  const transition = applicationMenuShortcutRecordingLeases.set(ownerId, false);
  if (transition.wasActive === transition.active) return;
  const result = applicationMenuConfigurationState.apply({ shortcutRecording: transition.active });
  if (result.menuChanged) installDesktopApplicationMenu();
  configureRegionCaptureShortcut();
  if (!transition.active) {
    void restoreShortcutsAfterRecording(GLOBAL_VOICE_APPLICATION_SHORTCUT_RECORDING_SUSPENSION);
    void globalVoiceShortcutRecovery.request();
  }
}

function nativeMenuRoleLabel(role: "resetZoom" | "zoomIn" | "zoomOut"): string {
  try {
    return Menu.buildFromTemplate([{ role }]).items[0]?.label ?? role;
  } catch {
    return role;
  }
}

function dispatchApplicationMenuCommand(command: DesktopApplicationMenuCommand): void {
  if (desktopUpdateStartupPhase !== undefined) return;
  if (command === "open-about" || command === "open-help" || command === "new-session" || command === "open-settings" || command === "open-task-status-settings" || command === "toggle-sidebar") {
    showMainWindow();
  }
  const [accepted] = applicationMenuConfigurationState.acceptCommand(command);
  if (accepted === undefined) return;
  const window = mainWindow;
  if (window === undefined || window.isDestroyed()) return;
  const send = (): void => {
    if (!window.isDestroyed()) window.webContents.send(DESKTOP_CHANNELS.applicationMenuCommand, accepted);
  };
  if (window.webContents.isLoading()) {
    window.webContents.once("did-finish-load", send);
  } else {
    send();
  }
}

async function initializeDesktopUpdateService(): Promise<void> {
  if (desktopUpdateService !== undefined) return;
  const feedUrl = selectedDesktopUpdateFeedUrl();
  const appImage = app.isPackaged && feedUrl !== undefined ? await openLinuxAppImageInstallation({
    imagePath: process.env["APPIMAGE"],
    mountPath: process.env["APPDIR"],
    resourcesPath: process.resourcesPath
  }) : undefined;
  const service = createDesktopUpdateService({
    driver: createElectronUpdateDriver(bundledElectronUpdater(), {
      once: (_event, listener) => nativeAutoUpdater.once("before-quit-for-update", listener),
      removeListener: (_event, listener) =>
        nativeAutoUpdater.removeListener("before-quit-for-update", listener),
      getUpdateDownloadedListeners: () => nativeAutoUpdater.listeners("update-downloaded"),
      removeUpdateDownloadedListener: (listener) =>
        nativeAutoUpdater.removeListener("update-downloaded", listener as never)
    }, {
      ...(process.platform !== "win32" ? {} : { verifyWindowsInstaller: verifyPackagedWindowsUpdatePublisher }),
      ...(appImage === undefined ? {} : { linuxAppImage: {
        installation: appImage,
        relaunch: path => Boolean(app.relaunch({ execPath: path, args: process.argv.slice(1) }))
      } }),
      quitHandoff: {
        once: (_event, listener) => app.once("will-quit", listener),
        removeListener: (_event, listener) => app.removeListener("will-quit", listener),
        quit: () => app.quit(),
        onQuitBlocked: subscribeDesktopQuitBlocked
      }
    }),
    isPackaged: app.isPackaged,
    platform: process.platform,
    currentVersion: app.getVersion(),
    appImagePath: appImage?.path,
    feedUrl,
    enableBackgroundPolling: false,
    prepareToApply: async version => {
      await stopManagedOrchestratorForUpdateApply();
      if (usesUpdateRelaunchPresentation) {
        await recordUpdateRelaunchPresentation(updatePresentationPath(), {
          sourceVersion: app.getVersion(), targetVersion: version, issuedAt: Date.now()
        }).catch(() => { process.stderr.write("JOKO_DESKTOP_UPDATE_PRESENTATION_MARKER_FAILED\n"); });
      }
    },
    recoverAfterApplyFailure: async () => {
      if (usesUpdateRelaunchPresentation) await deletePrivateFile(updatePresentationPath()).catch(() => undefined);
      await recoverManagedOrchestratorAfterUpdateApplyFailure();
    }
  });
  service.onStatus((status) => {
    broadcastDesktopUpdateStatus(status);
    if (desktopUpdateStartupPhase === undefined && status.status === "ready") {
      void desktopUpdateAutoRelaunchPolicy?.evaluate("status-ready");
    }
  });
  desktopUpdateService = service;
}

function updatePresentationPath(): string {
  return join(app.getPath("userData"), "update-presentation", "launch.json");
}

function initializeDesktopUpdateAutoSettings(): void {
  if (desktopUpdateAutoSettings !== undefined) return;
  desktopUpdateAutoSettings = createDesktopUpdateAutoSettingsStore(
    join(app.getPath("userData"), "auto-update-settings.json")
  );
}

function initializeDesktopUpdateChannelSettings(): void {
  if (desktopUpdateChannelSettings !== undefined) return;
  desktopUpdateChannelSettings = createDesktopUpdateChannelSettingsStore(
    join(app.getPath("userData"), "update-channel-settings.json")
  );
}

async function initializeDesktopKeepAwake(): Promise<void> {
  if (desktopKeepAwakeSettings === undefined) {
    desktopKeepAwakeSettings = createDesktopKeepAwakeSettingsStore(
      join(app.getPath("userData"), "keep-awake-settings.json")
    );
  }
  if (desktopKeepAwakeController === undefined) {
    desktopKeepAwakeController = createDesktopKeepAwakeController(powerSaveBlocker);
  }
  if (desktopKeepAwakeCoordinator === undefined) {
    desktopKeepAwakeCoordinator = createDesktopKeepAwakeSettingsCoordinator(
      desktopKeepAwakeSettings,
      desktopKeepAwakeController,
      (settings) => broadcastDesktopKeepAwakeSettings(
        applicationWindows(),
        DESKTOP_CHANNELS.keepAwakeChanged,
        settings
      )
    );
  }
  await desktopKeepAwakeCoordinator.initialize();
}

async function initializeDesktopWindowInteractionSettings(): Promise<void> {
  if (desktopWindowInteractionSettings === undefined) {
    desktopWindowInteractionSettings = createDesktopWindowInteractionSettingsStore(
      join(app.getPath("userData"), "window-interaction-settings.json")
    );
  }
  await desktopWindowInteractionSettings.initialize();
}

function quotaPanelWindowFactory(entry: string): () => BrowserWindow {
  const partition = session.fromPartition("joko-quota-panel", { cache: false });
  partition.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
  partition.setPermissionCheckHandler(() => false);
  partition.on("will-download", event => event.preventDefault());
  const development = navigationPolicy.developmentOrigin;
  if (!development) {
    partition.protocol.handle(DESKTOP_APP_SCHEME, async request => {
      const url = new URL(request.url);
      const resource = request.method === "GET" && !url.search && !url.hash &&
        (url.href === entry || url.pathname.startsWith("/assets/")) ? resolvePackagedAppResource(request.url, navigationPolicy) : undefined;
      if (!resource) return new Response(null, { status: 404 });
      const response = await net.fetch(pathToFileURL(resource).href, { bypassCustomProtocolHandlers: true });
      return securePackagedAppScriptResponse(response, resource);
    });
  }
  partition.webRequest.onBeforeRequest((request, reply) => {
    const url = new URL(request.url);
    const local = development ? url.origin === development : url.protocol === `${DESKTOP_APP_SCHEME}:` && url.hostname === "app";
    reply({ cancel: !local || request.method !== "GET" || request.resourceType === "mainFrame" && request.url !== entry });
  });
  return () => new BrowserWindow({
    width: 412, height: 550, frame: false, show: false, title: "Joko", skipTaskbar: true,
    maximizable: false, minimizable: false, resizable: false, fullscreenable: false, alwaysOnTop: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#202020" : "#ffffff",
    webPreferences: {
      preload: join(sourceDirectory, "quota-tray-preload.cjs"), session: partition,
      nodeIntegration: false, sandbox: true, contextIsolation: true, webSecurity: true, webviewTag: false,
      spellcheck: false, navigateOnDragDrop: false, backgroundThrottling: false
    }
  });
}

async function initializeDesktopMenuBar(): Promise<void> {
  const directory = resolve(app.isPackaged ? process.resourcesPath : sourceDirectory, "native-menu-bar");
  const resolveHelper = (): string | undefined => verifyMenuBarHelper({ directory, platform: process.platform, architecture: process.arch });
  const platform = process.platform;
  const supportsTray = platform === "win32" || platform === "linux";
  desktopMenuBar = new DesktopMenuBar({
    available: supportsTray || isMenubarSupportedPlatform(platform, operatingSystemRelease()) && resolveHelper() !== undefined,
    ...(supportsTray && { createTray: (deliver, onFailure) => {
      const entry = new URL("./quota-tray.html", navigationPolicy.developmentUrl ?? DESKTOP_APP_ENTRY_URL).href;
      return quotaTray = new QuotaTrayHost({ platform, entry, deliver, onFailure,
        createWindow: quotaPanelWindowFactory(entry), cursor: () => screen.getCursorScreenPoint(),
        workArea: point => screen.getDisplayNearestPoint(point).workArea, owner: currentMainWindowDocumentOccurrence
      });
    } }),
    store: createMenuBarSettingsStore(join(app.getPath("userData"), "menu-bar-settings.json")),
    resolveHelper,
    onSettings: settings => {
      if (platform === "linux") refreshTrayContextMenu();
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed() && isTrustedApplicationContents(window.webContents)) {
          try { window.webContents.send(DESKTOP_CHANNELS.menuBarSettingsChanged, settings); } catch { /* A retiring renderer cannot own native settings. */ }
        }
      }
    },
    onAction: action => {
      const contents = mainWindow?.webContents;
      if (contents && !contents.isDestroyed() && !contents.isLoading() && isTrustedApplicationContents(contents)) {
        try { contents.send(DESKTOP_CHANNELS.menuBarAction, action); } catch { /* A retired document cannot receive this intent. */ }
      }
    },
    onOpenApp: showMainWindow,
    onError: () => { process.stderr.write("JOKO_MENU_BAR_FAILED\n"); }
  });
  await desktopMenuBar.initialize();
  powerMonitor.on("suspend", suspendDesktopMenuBar);
  powerMonitor.on("lock-screen", () => { void desktopMenuBar?.suspend("lock").catch(() => undefined); });
  powerMonitor.on("resume", resumeDesktopMenuBar);
  powerMonitor.on("unlock-screen", () => { desktopMenuBar?.resume("lock"); });
}

function suspendDesktopMenuBar(): void { void desktopMenuBar?.suspend().catch(() => undefined); }
function resumeDesktopMenuBar(): void { desktopMenuBar?.resume(); }

async function initializeDesktopNativeTaskStatus(): Promise<void> {
  if (!nativeTaskStatusSupported) return;
  if (desktopNativeTaskStatusSettings === undefined) {
    desktopNativeTaskStatusSettings = createDesktopNativeTaskStatusSettingsStore(
      join(app.getPath("userData"), "native-task-status-settings.json")
    );
  }
  if (desktopNativeTaskStatusLayoutSettings === undefined) {
    desktopNativeTaskStatusLayoutSettings = createDesktopNativeTaskStatusLayoutSettingsStore(
      join(app.getPath("userData"), "native-task-status-layout.json")
    );
  }
  const [settings] = await Promise.all([
    desktopNativeTaskStatusSettings.initialize(),
    desktopNativeTaskStatusLayoutSettings.initialize()
  ]);
  if (macNativeTaskStatusHost === undefined) {
    macNativeTaskStatusHost = createMacNativeTaskStatusHost({
      supported: nativeTaskStatusSupported,
      getDisplays: desktopNativeTaskStatusDisplays,
      getCursorPoint: () => screen.getCursorScreenPoint(),
      getVisibleSessionIds: desktopNativeTaskStatusVisibleSessionIds,
      getLayoutPreferences: () => desktopNativeTaskStatusLayoutSettings?.get() ?? [],
      createWindow: createNativeTaskStatusWindow,
      onAction: dispatchNativeTaskStatusAction,
      onNewTask: () => dispatchApplicationMenuCommand("new-session"),
      onOpenSettings: () => dispatchApplicationMenuCommand("open-task-status-settings"),
      onToggleSounds: async () => {
        const current = requireDesktopNativeTaskStatusSettings().get();
        await commitDesktopNativeTaskStatusSettings({
          ...current,
          sounds: { ...current.sounds, enabled: !current.sounds.enabled }
        });
      },
      onLayoutPreference: async (preference) => {
        await desktopNativeTaskStatusLayoutSettings?.set(preference);
      },
      playSound: playDesktopNativeTaskStatusSound
    });
  }
  macNativeTaskStatusHost.setSettings(settings);
  macNativeTaskStatusHost.setApplicationFocused(isDesktopApplicationForeground());
  if (removeNativeTaskStatusPowerListeners === undefined) {
    const suspend = (reason: "sleep" | "lock"): void => {
      const active = nativeTaskStatusSuspensions.size === 0;
      nativeTaskStatusSuspensions.add(reason);
      if (active) retireNativeTaskStatusProjection();
    };
    const resume = (reason: "sleep" | "lock"): void => {
      if (nativeTaskStatusSuspensions.delete(reason) && nativeTaskStatusSuspensions.size === 0) requestNativeTaskStatusProjection(true);
    };
    const onSuspend = () => suspend("sleep");
    const onLock = () => suspend("lock");
    const onResume = () => resume("sleep");
    const onUnlock = () => resume("lock");
    powerMonitor.on("suspend", onSuspend);
    powerMonitor.on("lock-screen", onLock);
    powerMonitor.on("resume", onResume);
    powerMonitor.on("unlock-screen", onUnlock);
    removeNativeTaskStatusPowerListeners = () => {
      powerMonitor.removeListener("suspend", onSuspend);
      powerMonitor.removeListener("lock-screen", onLock);
      powerMonitor.removeListener("resume", onResume);
      powerMonitor.removeListener("unlock-screen", onUnlock);
    };
  }
  if (nativeTaskStatusDisplayRefresh === undefined) {
    nativeTaskStatusDisplayRefresh = () => macNativeTaskStatusHost?.refreshDisplays();
    screen.on("display-added", nativeTaskStatusDisplayRefresh);
    screen.on("display-removed", nativeTaskStatusDisplayRefresh);
    screen.on("display-metrics-changed", nativeTaskStatusDisplayRefresh);
  }
}

function createNativeTaskStatusWindow(bounds: NativeTaskStatusWindowBounds): NativeTaskStatusWindow {
  // Keep the bounded task list in the response body so artwork and task text
  // do not count towards Chromium's navigation URL limit.
  const documentSession = session.fromPartition("joko-task-status", { cache: false });
  if (!documentSession.protocol.isProtocolHandled(NATIVE_TASK_STATUS_DOCUMENT_SCHEME)) {
    documentSession.protocol.handle(NATIVE_TASK_STATUS_DOCUMENT_SCHEME, (request) => {
      const document = request.method === "GET" ? nativeTaskStatusDocuments.get(request.url) : undefined;
      if (document === undefined) return new Response(null, { status: 404 });
      return new Response(document, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    });
    documentSession.setPermissionCheckHandler(() => false);
    documentSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  }
  let documentUrl: string | undefined;
  const retireDocument = (): void => {
    if (documentUrl !== undefined) nativeTaskStatusDocuments.delete(documentUrl);
    documentUrl = undefined;
  };
  const window = new BrowserWindow({
    ...bounds,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    alwaysOnTop: true,
    skipTaskbar: true,
    ...NATIVE_TASK_STATUS_WINDOW_INTERACTION,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    hasShadow: false,
    ...(process.platform === "darwin" ? {
      roundedCorners: true,
      vibrancy: "popover" as const,
      visualEffectState: "active" as const
    } : {}),
    title: "Joko task status",
    webPreferences: {
      session: documentSession,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      safeDialogs: true
    }
  });
  const createdAt = Date.now();
  const lifecycle: PackagedSmokeNativeTaskStatusLifecycleReceipt[] = [];
  let loads = 0;
  if (packagedSmoke) packagedSmokeNativeTaskStatusLifecycle.set(window, lifecycle);
  const record = (
    event: PackagedSmokeNativeTaskStatusLifecycleReceipt["event"],
    detail: Omit<PackagedSmokeNativeTaskStatusLifecycleReceipt, "event" | "elapsedMs"> = {}
  ): void => {
    if (!packagedSmoke) return;
    lifecycle.push({ event, elapsedMs: Math.max(0, Date.now() - createdAt), ...detail });
    if (lifecycle.length > 32) lifecycle.shift();
  };
  record("created", { width: bounds.width, height: bounds.height });
  if (process.platform === "darwin") {
    window.setAlwaysOnTop(true, "screen-saver", 1);
    window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    window.setWindowButtonVisibility(false);
  } else {
    window.setAlwaysOnTop(true, "pop-up-menu");
  }
  window.on("closed", () => {
    retireDocument();
    record("closed");
  });
  window.webContents.on("render-process-gone", (_event, details) => {
    const reason = (["clean-exit", "abnormal-exit", "killed", "crashed", "oom", "launch-failed",
      "integrity-failure", "memory-eviction"] as const).find((candidate) => candidate === details.reason) ?? "other";
    record("renderer-gone", { reason, ...(Number.isSafeInteger(details.exitCode) ? { exitCode: details.exitCode } : {}) });
    if (!window.isDestroyed()) window.destroy();
  });
  return Object.freeze({
    isDestroyed: () => window.isDestroyed(),
    setBounds: (next: NativeTaskStatusWindowBounds) => {
      record("bounds-requested", { width: next.width, height: next.height });
      window.setBounds(next, false);
    },
    loadDocument: (document: string) => {
      const load = ++loads;
      record("load-started", { load });
      retireDocument();
      const url = `${NATIVE_TASK_STATUS_DOCUMENT_SCHEME}://panel/${randomUUID()}`;
      documentUrl = url;
      nativeTaskStatusDocuments.set(url, document);
      const loading = window.loadURL(url).finally(() => { if (documentUrl === url) retireDocument(); });
      void loading.then(() => record("load-completed", { load, current: load === loads }), (error: unknown) => {
        const code = error !== null && typeof error === "object" && "code" in error ? error.code : undefined;
        const reason = (["ERR_ABORTED", "ERR_INVALID_URL", "ERR_FAILED", "ERR_ACCESS_DENIED"] as const)
          .find((candidate) => candidate === code) ?? "other";
        record("load-failed", { load, current: load === loads, reason });
      });
      return loading;
    },
    showInactive: () => { record("show-inactive"); window.showInactive(); },
    destroy: (reason?: NativeTaskStatusWindowRetirementReason) => {
      record("destroy-requested", { reason: reason ?? "unspecified" });
      window.destroy();
    },
    onClosed: (listener: () => void) => window.on("closed", listener),
    onWillNavigate: (listener: (url: string) => void) => window.webContents.on("will-navigate", (event, url) => {
      event.preventDefault();
      record("navigation-prevented");
      listener(url);
    }),
    onBoundsChanged: (listener: (next: NativeTaskStatusWindowBounds) => void) => {
      const notify = (): void => {
        if (window.isDestroyed()) return;
        const next = window.getBounds();
        listener(Object.freeze({ x: next.x, y: next.y, width: next.width, height: next.height }));
      };
      window.on("moved", notify);
      window.on("resized", notify);
    },
    denyNewWindows: () => {
      window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    }
  });
}

function desktopNativeTaskStatusDisplays(): readonly DesktopNativeTaskStatusDisplay[] {
  if (!nativeTaskStatusSupported) return [];
  const primaryId = screen.getPrimaryDisplay().id;
  return screen.getAllDisplays().map((display, index) => Object.freeze({
    id: display.id,
    name: display.label.trim() || `Display ${index + 1}`,
    primary: display.id === primaryId,
    bounds: Object.freeze({
      x: display.bounds.x,
      y: display.bounds.y,
      width: display.bounds.width,
      height: display.bounds.height
    })
  }));
}

let pendingTaskWindowFocus: { contents: WebContents; sessionId: string; identity: string; token: string } | undefined;

function acknowledgeTaskWindowFocus(contents: WebContents): void {
  const request = pendingTaskWindowFocus;
  if (!request || request.contents !== contents || contents.isDestroyed()) return;
  const window = BrowserWindow.fromWebContents(contents);
  if (!window?.isFocused() || window.isMinimized() || !window.isVisible()) return;
  const sessions = nativeTaskStatusVisibleSessionsByContents.get(contents);
  if (!sessions?.length) return;
  pendingTaskWindowFocus = undefined;
  if (sessions.some(key => taskAlertAddress(key)?.identity === request.identity)) {
    macNativeTaskStatusHost?.acknowledgeFocus(request.sessionId, request.token);
  }
}

function focusNativeTaskWindow(sender: WebContents, sessionId: string, partnerId: string | undefined, token: string | undefined): boolean {
  const target = taskAlertAddress(sessionId);
  if (!target) throw new TypeError("Invalid native task window identity.");
  const entries = [...sessionWindows.values()].filter(window => !window.isDestroyed()).map(window => ({
    window, owner: sessionWindows.ownerForContents(window.webContents)!, lastFocus: taskWindowLastFocus.get(window) ?? 0
  }));
  const candidates = [...entries, ...partnerWindows.values()].filter(({ window }) => !window.isDestroyed()
    && !window.webContents.isDestroyed()).map(entry => ({ ...entry,
    booting: entry.window.webContents.isLoadingMainFrame(),
    sessions: nativeTaskStatusVisibleSessionsByContents.get(entry.window.webContents) ?? []
  }));
  const window = taskAlertWindow(candidates, target, partnerId);
  if (!window) {
    if (!showCurrentMainWindowOwner(sender)) throw new Error("The main window is unavailable.");
    return false;
  }
  if (!canRevealApplicationWindow()) throw new Error("The task window is unavailable.");
  const contents = window.webContents;
  if (token) pendingTaskWindowFocus = { contents, sessionId, token, identity: target.identity };
  showWindowFromTray(window);
  promoteExternalWindowActivation(process.platform, app, window);
  acknowledgeTaskWindowFocus(contents);
  return true;
}

function desktopNativeTaskStatusVisibleSessionIds(): readonly string[] {
  const sessionIds = new Set<string>();
  for (const [contents, visibleSessionIds] of nativeTaskStatusVisibleSessionsByContents) {
    // A private Partner window can confirm its own destination, never suppress another window's status.
    if (contents.isDestroyed() || partnerWindows.has(contents)) continue;
    const window = BrowserWindow.fromWebContents(contents);
    if (window === null || window.isDestroyed() || !window.isVisible() || window.isMinimized()) continue;
    for (const sessionId of visibleSessionIds) sessionIds.add(sessionId);
  }
  return Object.freeze([...sessionIds]);
}

function setDesktopNativeTaskStatusVisibility(
  contents: WebContents,
  visibleSessionIds: readonly string[]
): void {
  nativeTaskStatusVisibleSessionsByContents.set(contents, visibleSessionIds);
  acknowledgeTaskWindowFocus(contents);
  macNativeTaskStatusHost?.refreshVisibility();
}

function clearDesktopNativeTaskStatusVisibility(contents: WebContents): void {
  if (pendingTaskWindowFocus?.contents === contents) pendingTaskWindowFocus = undefined;
  if (!nativeTaskStatusVisibleSessionsByContents.delete(contents)) return;
  macNativeTaskStatusHost?.refreshVisibility();
}

function installDesktopNativeTaskStatusVisibilityLifecycle(window: BrowserWindow): void {
  window.on("focus", () => acknowledgeTaskWindowFocus(window.webContents));
  const refresh = (): void => macNativeTaskStatusHost?.refreshVisibility();
  window.on("show", refresh);
  window.on("hide", refresh);
  window.on("minimize", refresh);
  window.on("restore", refresh);
  window.once("closed", () => {
    window.removeListener("show", refresh);
    window.removeListener("hide", refresh);
    window.removeListener("minimize", refresh);
    window.removeListener("restore", refresh);
  });
}

async function playDesktopNativeTaskStatusSound(sound: DesktopNativeTaskStatusSoundChoice): Promise<void> {
  if (process.platform !== "darwin" || isSilentDesktopNativeTaskStatusSound(sound)) return;
  const path = sound.type === "custom"
    ? sound.path
    : join(app.isPackaged ? process.resourcesPath : app.getAppPath(),
      ...(app.isPackaged ? ["native-task-status-sounds"] : ["resources", "native-task-status-sounds"]),
      `${sound.id}.mp3`);
  if (!isAbsolute(path) || (sound.type === "custom" && ![".mp3", ".wav", ".wave", ".aiff", ".aif", ".m4a", ".caf"]
    .includes(extname(path).toLowerCase()))) throw new TypeError("Native task-status sound path is invalid.");
  const info = await stat(path);
  if (!info.isFile()) throw new TypeError("Native task-status sound must be a regular file.");
  await new Promise<void>((resolvePlayback, rejectPlayback) => {
    const child = spawn("/usr/bin/afplay", [path], { stdio: "ignore", windowsHide: true });
    child.once("error", rejectPlayback);
    child.once("exit", (code, signal) => {
      if (code === 0 && signal === null) {
        resolvePlayback();
        return;
      }
      rejectPlayback(new Error(signal === null
        ? `Native task-status sound playback exited with code ${code ?? "unknown"}.`
        : `Native task-status sound playback was terminated by ${signal}.`));
    });
  });
}

function dispatchNativeTaskStatusAction(action: DesktopNativeTaskStatusAction): boolean {
  if (!nativeTaskStatusSupported) return false;
  if (action.kind === "focus") pendingTaskWindowFocus = undefined;
  return deliverDesktopNativeTaskStatusAction(action, {
    revealMainWindow: showMainWindow,
    currentMainWindow: () => mainWindow,
    isWindowAvailable: (window) => !window.isDestroyed() && !window.webContents.isDestroyed(),
    dispatch: (window, currentAction) => {
      const send = (): void => {
        if (mainWindow !== window || window.isDestroyed() || window.webContents.isDestroyed()) return;
        window.webContents.send(DESKTOP_CHANNELS.nativeTaskStatusAction, currentAction);
      };
      if (window.webContents.isLoading()) window.webContents.once("did-finish-load", send);
      else send();
    }
  });
}

function clearNativeTaskStatusProjection(): void {
  desktopMenuBar?.clear();
  retireNativeTaskStatusProjection();
}

function retireNativeTaskStatusProjection(): void {
  if (!nativeTaskStatusSupported) return;
  pendingTaskWindowFocus = undefined;
  nativeTaskStatusProjectionRevision += 1;
  nativeTaskStatusVisibleSessionsByContents.clear();
  macNativeTaskStatusHost?.clearProjection();
}

function requestNativeTaskStatusProjection(refresh: boolean): void {
  if (!nativeTaskStatusSupported || nativeTaskStatusSuspensions.size !== 0 || quitting) return;
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed()) continue;
    const contents = window.webContents;
    if (contents.isDestroyed() || contents.isLoadingMainFrame() || (window !== mainWindow && !sessionWindows.hasContents(contents)
      && partnerWindows.get(contents)?.owner.kind !== "private") || !isTrustedApplicationContents(contents)) continue;
    if (!refresh && nativeTaskStatusRequestedRevision.get(contents) === nativeTaskStatusProjectionRevision) continue;
    try {
      contents.send(DESKTOP_CHANNELS.nativeTaskStatusProjectionRequested, nativeTaskStatusProjectionRevision, refresh);
      nativeTaskStatusRequestedRevision.set(contents, nativeTaskStatusProjectionRevision);
    } catch { /* A retiring document cannot publish native task status. */ }
  }
}

function assertNativeTaskStatusProjectionRevision(revision: unknown): void {
  if (!nativeTaskStatusSupported || macNativeTaskStatusHost === undefined || nativeTaskStatusSuspensions.size !== 0
    || revision !== nativeTaskStatusProjectionRevision) {
    throw new Error("Native task status requires a current active projection.");
  }
}

function requireDesktopNativeTaskStatusSettings(): DesktopNativeTaskStatusSettingsStore {
  if (!nativeTaskStatusSupported || desktopNativeTaskStatusSettings === undefined) {
    throw new Error("Native task status is not supported on this system.");
  }
  return desktopNativeTaskStatusSettings;
}

async function commitDesktopNativeTaskStatusSettings(
  input: DesktopNativeTaskStatusSettings
): Promise<DesktopNativeTaskStatusSettings> {
  const next = parseDesktopNativeTaskStatusSettings(input);
  const settings = await requireDesktopNativeTaskStatusSettings().set(next);
  macNativeTaskStatusHost?.setSettings(settings);
  broadcastDesktopNativeTaskStatusSettings(settings);
  return settings;
}

function activationClickBrowserWindowOptions(): Readonly<{ acceptFirstMouse: boolean }> | Readonly<Record<string, never>> {
  if (process.platform !== "darwin") return Object.freeze({});
  return Object.freeze({
    acceptFirstMouse: !requireDesktopWindowInteractionSettings().get().swallowActivationClick
  });
}

function selectedDesktopUpdateFeedUrl(): string | undefined {
  return requireDesktopUpdateChannelSettings().get().enableBeta
    ? desktopUpdateFeeds.beta
    : desktopUpdateFeeds.release;
}

function shouldRunDesktopUpdateStartup(): boolean {
  const status = requireDesktopUpdateService().getStatus();
  return app.isPackaged && selectedDesktopUpdateFeedUrl() !== undefined &&
    status.status === "idle" && status.availability === "available";
}

function beginDesktopUpdateStartup(): Promise<void> {
  if (desktopUpdateStartupCheck !== undefined) return desktopUpdateStartupCheck;
  if (desktopUpdateStartupPhase === undefined) {
    releaseDesktopUpdateStartup();
    return Promise.resolve();
  }
  desktopUpdateStartupPhase = { kind: "checking" };
  broadcastDesktopUpdateStatus(requireDesktopUpdateService().getStatus());
  const operation = runDesktopUpdateStartupCheck({
    service: requireDesktopUpdateService(),
    isPackaged: app.isPackaged,
    currentVersion: app.getVersion(),
    fetchManifestVersion: () => {
      const feedUrl = selectedDesktopUpdateFeedUrl();
      return feedUrl === undefined
        ? Promise.resolve(null)
        : fetchDesktopUpdateManifestVersion({
          feedUrl,
          platform: process.platform,
          architecture: process.arch,
          fetch: net.fetch
        });
    }
  }).then((result) => {
    if (result.kind === "ready") {
      const status = requireDesktopUpdateService().getStatus();
      if (status.status === "ready" && status.version === result.version) {
        desktopUpdateStartupPhase = { kind: "ready", version: result.version };
        broadcastDesktopUpdateStatus(status);
        return;
      }
    } else if (result.kind === "download-failed") {
      desktopUpdateStartupPhase = { kind: "download-failed" };
      broadcastDesktopUpdateStatus(requireDesktopUpdateService().getStatus());
      return;
    }
    releaseDesktopUpdateStartup();
  }).catch(() => {
    desktopUpdateStartupPhase = { kind: "download-failed" };
    broadcastDesktopUpdateStatus(requireDesktopUpdateService().getStatus());
  }).finally(() => {
    if (desktopUpdateStartupCheck === operation) desktopUpdateStartupCheck = undefined;
  });
  desktopUpdateStartupCheck = operation;
  return operation;
}

async function checkDesktopUpdateFromRenderer(): Promise<Awaited<ReturnType<DesktopUpdateService["check"]>>> {
  const phase = desktopUpdateStartupPhase;
  if (phase === undefined) return requireDesktopUpdateService().check();
  if (phase.kind === "ready") return { status: "available", version: phase.version };
  await beginDesktopUpdateStartup();
  const after = desktopUpdateStartupPhase;
  if (after?.kind === "ready") return { status: "available", version: after.version };
  if (after?.kind === "download-failed") return { status: "failed", errorKind: "download" };
  const status = requireDesktopUpdateService().getStatus();
  if (status.status === "error") return { status: "failed", errorKind: status.errorKind };
  if (status.status === "manual-download") return { status: "manual-download", reason: status.reason };
  if (status.status === "idle" && status.availability === "unavailable") {
    return { status: "unavailable", reason: status.reason };
  }
  return { status: "up-to-date" };
}

function desktopUpdateStatusForRenderer(status: DesktopUpdateStatus): DesktopUpdateStatus {
  const phase = desktopUpdateStartupPhase;
  if (phase === undefined) return status;
  if (phase.kind === "ready") return Object.freeze({ status: "ready", version: phase.version, startup: true });
  if (phase.kind === "download-failed") {
    return Object.freeze({ status: "error", errorKind: "download", startup: true });
  }
  if (phase.kind === "checking" &&
    status.status !== "downloading" && status.status !== "superseding" && status.status !== "error") {
    return Object.freeze({ status: "checking", startup: true });
  }
  return Object.freeze({ ...status, startup: true });
}

function broadcastDesktopUpdateStatus(status: DesktopUpdateStatus): void {
  const contents = getLiveWebContents(mainWindow);
  if (contents !== null) {
    try {
      contents.send(DESKTOP_CHANNELS.updateStatus, desktopUpdateStatusForRenderer(status));
    } catch {
      // A renderer reload/crash is an observer failure, never an updater state
      // transition. getStatus provides the authoritative snapshot on remount.
    }
  }
}

function destroyExtensionWindows(): void {
  const windows = [...extensionWindows.values()];
  extensionWindows.clear();
  extensionWindowIdsByContents.clear();
  extensionWindowStates.clear();
  for (const window of windows) {
    if (!window.isDestroyed()) window.destroy();
  }
}

function canApplyMainWindowClose(): boolean {
  return canShowDesktopWindow({
    quitting,
    channelQuitHandoffPending: desktopUpdateChannelQuitHandoffPending,
    nativeInstallQuitHandoffPending: desktopUpdateNativeInstallQuitHandoffPending,
    completeExitQuitHandoffPending: desktopCompleteExitQuitHandoffPending
  }) && desktopUpdateChannelRelaunch === undefined && desktopUpdateService?.isRelaunching() !== true;
}

function broadcastDesktopMainWindowCloseSettings(settings: DesktopMainWindowCloseSettings): void {
  for (const window of applicationWindows()) {
    const contents = getLiveWebContents(window);
    if (contents !== null) {
      try { contents.send(DESKTOP_CHANNELS.mainWindowCloseSettingsChanged, settings); }
      catch { /* Renderer availability does not change the committed device setting. */ }
    }
  }
}

function broadcastDesktopWallpaperSettings(settings: DesktopWallpaperSettings): void {
  for (const window of applicationWindows()) {
    const contents = getLiveWebContents(window);
    if (contents === null || !isTrustedApplicationContents(contents)) continue;
    try { contents.send(DESKTOP_CHANNELS.wallpaperChanged, settings); }
    catch { /* Confirmed settings remain authoritative when an observer retires. */ }
  }
}

function captureDesktopWallpaperOwner(event: IpcMainInvokeEvent): () => void {
  assertTrustedIpcSender(event);
  const scope = nativeFileActionScope(event);
  return (): void => {
    if (!scope.isCurrent() || !canApplyMainWindowClose()) throw new Error("The wallpaper Document is no longer current.");
    assertTrustedIpcSender(event);
  };
}

function broadcastDesktopNativeTaskStatusSettings(settings: DesktopNativeTaskStatusSettings): void {
  for (const window of applicationWindows()) {
    const contents = getLiveWebContents(window);
    if (contents !== null) {
      try { contents.send(DESKTOP_CHANNELS.nativeTaskStatusSettingsChanged, settings); }
      catch { /* Confirmed settings remain authoritative when an observer retires. */ }
    }
  }
}

function broadcastDesktopUpdateChannelSettings(settings: DesktopUpdateChannelSettings): void {
  broadcastDesktopUpdateSettings(applicationWindows(), DESKTOP_CHANNELS.updateChannelSettingsChanged, settings);
}

function releaseDesktopUpdateStartup(): void {
  const wasActive = desktopUpdateStartupPhase !== undefined;
  desktopUpdateStartupPhase = undefined;
  if (wasActive && desktopUpdateService !== undefined) {
    broadcastDesktopUpdateStatus(desktopUpdateService.getStatus());
  }
  desktopUpdateService?.startBackgroundPolling();
  void ensureDesktopUpdateAutoRelaunchPolicy();
  void beginManagedOrchestratorInitialization();
}

function ensureDesktopUpdateAutoRelaunchPolicy(): Promise<void> {
  if (desktopUpdateAutoRelaunchPolicy !== undefined) return Promise.resolve();
  if (desktopUpdateAutoRelaunchPolicyInitialization !== undefined) {
    return desktopUpdateAutoRelaunchPolicyInitialization;
  }
  const operation = (async () => {
    const settings = desktopUpdateAutoSettings;
    if (settings === undefined || quitting || desktopUpdateLifecycleDisposed) return;
    await settings.initialize();
    if (quitting || desktopUpdateLifecycleDisposed || desktopUpdateAutoRelaunchPolicy !== undefined) return;
    const service = requireDesktopUpdateService();
    desktopUpdateAutoRelaunchPolicy = createDesktopUpdateAutoRelaunchPolicy({
      isPackaged: app.isPackaged,
      getEnabled: () => settings.get().autoRelaunchOnIdle,
      getStatus: service.getStatus,
      isRelaunching: service.isRelaunching,
      probeActivity: probeCurrentManagedRuntimeActivity,
      readIdleTimeSeconds: () => powerMonitor.getSystemIdleTime(),
      readIdleState: () => powerMonitor.getSystemIdleState(10 * 60),
      requestRelaunch: stillIdle => requestDesktopUpdateRelaunch({ allowBusy: false, stillIdle }),
      powerEvents: {
        on: (event, listener) => {
          if (event === "resume") return powerMonitor.on("resume", listener);
          if (event === "unlock-screen") return powerMonitor.on("unlock-screen", listener);
          return powerMonitor.on("user-did-become-active", listener);
        },
        removeListener: (event, listener) => {
          if (event === "resume") return powerMonitor.removeListener("resume", listener);
          if (event === "unlock-screen") return powerMonitor.removeListener("unlock-screen", listener);
          return powerMonitor.removeListener("user-did-become-active", listener);
        }
      }
    });
    if (service.getStatus().status === "ready") {
      void desktopUpdateAutoRelaunchPolicy.evaluate("policy-started-ready");
    }
  })().finally(() => {
    if (desktopUpdateAutoRelaunchPolicyInitialization === operation) {
      desktopUpdateAutoRelaunchPolicyInitialization = undefined;
    }
  });
  desktopUpdateAutoRelaunchPolicyInitialization = operation;
  return operation;
}

async function requestDesktopUpdateRelaunch({ allowBusy, expectedVersion, stillIdle }: {
  readonly allowBusy: boolean;
  readonly expectedVersion?: string;
  readonly stillIdle?: () => boolean;
}): Promise<DesktopUpdateRelaunchResult> {
  if (desktopUpdateStartupPhase !== undefined || desktopUpdateChannelChangePending ||
    desktopUpdateChannelRelaunch !== undefined || quitting) return { accepted: false, reason: "not-ready" };
  const service = requireDesktopUpdateService();
  const snapshot = service.getStatus();
  if (snapshot.status !== "ready" || service.isRelaunching()
    || expectedVersion !== undefined && snapshot.version !== expectedVersion) return { accepted: false, reason: "not-ready" };
  if (managedOrchestratorStatus.state !== "disabled" && managedOrchestratorStatus.state === "ready" &&
    managedOrchestratorRuntime === undefined && managedOrchestratorInitialization === undefined) {
    return { accepted: false, reason: "busy" };
  }
  if (!allowBusy) {
    const activity = await probeCurrentManagedRuntimeActivity().catch(() => undefined);
    if (activity === undefined || activity.blocksShutdown) return { accepted: false, reason: "busy" };
    if (stillIdle && !isDesktopUpdateActivityQuietForAutoRelaunch(activity, Date.now())) {
      return { accepted: false, reason: "busy" };
    }
    const current = service.getStatus();
    if (desktopUpdateStartupPhase !== undefined || desktopUpdateChannelChangePending ||
      desktopUpdateChannelRelaunch !== undefined || quitting || current.status !== "ready" ||
      current.version !== snapshot.version || service.isRelaunching()) {
      return { accepted: false, reason: "not-ready" };
    }
  }
  return service.relaunch(snapshot.version, stillIdle);
}

async function requestDesktopStartupRelaunch(): Promise<DesktopUpdateRelaunchResult> {
  const phase = desktopUpdateStartupPhase;
  const service = requireDesktopUpdateService();
  if (phase?.kind !== "ready" || service.isRelaunching() || desktopUpdateChannelChangePending ||
    desktopUpdateChannelRelaunch !== undefined || quitting) return { accepted: false, reason: "not-ready" };
  const snapshot = service.getStatus();
  if (snapshot.status !== "ready" || snapshot.version !== phase.version) {
    releaseDesktopUpdateStartup();
    return { accepted: false, reason: "not-ready" };
  }
  const busy = await probeDesktopStartupManagedRuntimeActivity().catch(() => true);
  const currentPhase = desktopUpdateStartupPhase;
  const current = service.getStatus();
  if (busy || currentPhase?.kind !== "ready" || currentPhase.version !== phase.version ||
    desktopUpdateChannelChangePending || desktopUpdateChannelRelaunch !== undefined || quitting ||
    current.status !== "ready" || current.version !== phase.version || service.isRelaunching()) {
    releaseDesktopUpdateStartup();
    return { accepted: false, reason: busy ? "busy" : "not-ready" };
  }
  const result = await service.relaunch();
  if (!result.accepted) releaseDesktopUpdateStartup();
  return result;
}

async function probeDesktopBetaUpdateChannel(): Promise<boolean> {
  if (!app.isPackaged) return true;
  const feedUrl = desktopUpdateFeeds.beta;
  if (feedUrl === undefined) return false;
  return await fetchDesktopUpdateManifestVersion({
    feedUrl,
    platform: process.platform,
    architecture: process.arch,
    fetch: net.fetch
  }) !== null;
}

async function writeDesktopUpdateChannelSettings(
  operation: (store: DesktopUpdateChannelSettingsStore) => Promise<DesktopUpdateChannelSettings>
): Promise<DesktopUpdateChannelSettings> {
  const service = requireDesktopUpdateService();
  if (desktopUpdateChannelChangePending || desktopUpdateChannelRelaunch !== undefined ||
    desktopUpdateStartupPhase !== undefined || service.isRelaunching() ||
    service.isFeedChangePending() || quitting) {
    throw new Error("Desktop update channel is busy.");
  }
  const store = requireDesktopUpdateChannelSettings();
  const previous = store.get();
  desktopUpdateChannelChangePending = true;
  try {
    const settings = await operation(store);
    broadcastDesktopUpdateChannelSettings(settings);
    if (settings.enableBeta !== previous.enableBeta) {
      const feedUrl = settings.enableBeta ? desktopUpdateFeeds.beta : desktopUpdateFeeds.release;
      if (feedUrl !== undefined) await service.changeFeed(feedUrl);
      service.startBackgroundPolling();
    }
    return settings;
  } finally {
    desktopUpdateChannelChangePending = false;
  }
}

function requestDesktopUpdateChannelRelaunch(
  allowBusy: boolean
): Promise<DesktopUpdateRelaunchResult> {
  if (desktopUpdateChannelRelaunch !== undefined) return desktopUpdateChannelRelaunch;
  const operation = performDesktopUpdateChannelRelaunch(allowBusy).finally(() => {
    if (desktopUpdateChannelRelaunch === operation) desktopUpdateChannelRelaunch = undefined;
  });
  desktopUpdateChannelRelaunch = operation;
  return operation;
}

async function performDesktopUpdateChannelRelaunch(
  allowBusy: boolean
): Promise<DesktopUpdateRelaunchResult> {
  if (desktopUpdateChannelChangePending || desktopUpdateStartupPhase !== undefined ||
    requireDesktopUpdateService().isRelaunching() || quitting) {
    return { accepted: false, reason: "not-ready" };
  }
  if (!allowBusy) {
    const activity = await probeCurrentManagedRuntimeActivity().catch(() => undefined);
    if (activity === undefined || activity.blocksShutdown) return { accepted: false, reason: "busy" };
    if (desktopUpdateStartupPhase !== undefined || desktopUpdateChannelChangePending ||
      requireDesktopUpdateService().isRelaunching() || quitting) {
      return { accepted: false, reason: "not-ready" };
    }
  }
  try {
    await stopManagedOrchestratorForCompleteExit();
  } catch {
    await recoverManagedOrchestratorAfterUpdateApplyFailure().catch(() => undefined);
    reconcileDesktopDevicePeerAgentLifecycle();
    return { accepted: false, reason: "orchestrator-shutdown-failed" };
  }
  let handedOff = false;
  desktopUpdateChannelQuitHandoffPending = true;
  try {
    handedOff = await requestDesktopUpdateChannelRelaunchHandoff({
      app,
      onQuitBlocked: subscribeDesktopQuitBlocked
    });
  } finally {
    desktopUpdateChannelQuitHandoffPending = false;
  }
  if (handedOff) {
    disposeDesktopUpdateLifecycle();
    return { accepted: true };
  }
  // before-quit raises this flag before renderer beforeunload can cancel the
  // exit. Clear it before recovery so the stopped managed authority and its
  // exit fence are restored, and a later unrelated will-quit cannot relaunch.
  quitting = false;
  await recoverManagedOrchestratorAfterUpdateApplyFailure().catch(() => undefined);
  showMainWindow();
  return { accepted: false, reason: "apply-failed" };
}

async function probeCurrentManagedRuntimeActivity(): Promise<{
  readonly blocksShutdown: boolean;
  readonly lastBlockingActivityAtMs?: number;
}> {
  // A configured-disabled host has no local runtime. An explicitly signed-out
  // host still owns its child until complete exit but no longer has authority
  // to inspect it, so update activity must remain fail-closed.
  if (managedOrchestratorStatus.state === "disabled") {
    if (managedOrchestratorRuntime !== undefined) {
      throw new Error("A signed-out managed runtime is still owned until complete exit.");
    }
    return { blocksShutdown: false, lastBlockingActivityAtMs: 0 };
  }
  if (managedOrchestratorStatus.state !== "ready" || managedOrchestratorRuntime === undefined ||
    managedOrchestratorExitFence.shutdownStarted) throw new Error("Managed runtime authority is unavailable.");
  const connection = managedOrchestratorStatus.connection;
  const runtime = managedOrchestratorRuntime;
  if (!sameManagedOrchestratorConnection(connection, runtime.connection)) {
    throw new Error("Managed runtime ownership is unavailable.");
  }
  return probeManagedRuntimeActivity({
    connection,
    readAuthKey: readCredential,
    isAuthorityCurrent: (candidate) => managedOrchestratorStatus.state === "ready" &&
      managedOrchestratorRuntime === runtime && !managedOrchestratorExitFence.shutdownStarted &&
      sameManagedOrchestratorConnection(managedOrchestratorStatus.connection, candidate) &&
      sameManagedOrchestratorConnection(runtime.connection, candidate)
  });
}

async function probeDesktopStartupManagedRuntimeActivity(): Promise<boolean> {
  if (managedOrchestratorStatus.state === "disabled") return managedOrchestratorRuntime !== undefined;
  if (managedOrchestratorRuntime !== undefined || managedOrchestratorInitialization !== undefined) return true;
  const path = join(app.getPath("userData"), "managed-orchestrator-host", "connection.json");
  const saved = await readManagedOrchestratorConnectionState(path);
  if (saved.kind === "missing") return false;
  if (saved.kind !== "connection") return true;
  const probe = await probeManagedOrchestratorConnection({
    connection: saved.connection,
    readAuthKey: readCredential
  });
  const unchanged = async (): Promise<boolean> => {
    const current = await readManagedOrchestratorConnectionState(path);
    return current.kind === "connection" && sameManagedOrchestratorConnection(current.connection, saved.connection) &&
      managedOrchestratorRuntime === undefined && managedOrchestratorInitialization === undefined;
  };
  if (probe === "absent") return !await unchanged();
  if (probe !== "authenticated" || !await unchanged()) return true;
  await probeManagedRuntimeActivity({
    connection: saved.connection,
    readAuthKey: readCredential,
    isAuthorityCurrent: () => unchanged()
  });
  // A live daemon cannot be stopped through the fresh process's child handle.
  // Even when it reports idle, ownership is indeterminate, so startup apply
  // remains fail-closed and normal initialization adopts it instead.
  return true;
}

function sameManagedOrchestratorConnection(
  left: DesktopManagedOrchestratorConnection,
  right: DesktopManagedOrchestratorConnection
): boolean {
  return left.profileId === right.profileId && left.deviceId === right.deviceId &&
    left.serverId === right.serverId && left.name === right.name && left.origin === right.origin && left.endpointPublicKey === right.endpointPublicKey;
}

function requireDesktopRemoteDesktopSettings(): DesktopRemoteDesktopSettingsStore {
  const settings = desktopRemoteDesktopSettings;
  if (settings === undefined) throw new Error("Desktop Remote Desktop settings are unavailable.");
  return settings;
}

const remoteDesktopConsentPrompt = new RemoteDesktopConsentPromptOwner();
const remoteSettingsNavigation = new RemoteSettingsNavigation();
const localAgentReview = new LocalAgentReviewOwner();

async function askDesktopRemoteDesktopConsent(request: { readonly controllerDeviceId: string; readonly purpose: string; readonly signal: AbortSignal },
  lookupController: () => Promise<string | undefined>, hostCurrent: () => boolean): Promise<RemoteDesktopConsentStatus> {
  const Status = RemoteDesktopConsentStatus;
  const window = mainWindow;
  const contents = getLiveWebContents(window);
  const document = currentMainWindowDocumentOccurrence();
  if (!window || !contents || !document) return Status.UNAVAILABLE;
  const current = () => !request.signal.aborted && hostCurrent() && mainWindow === window && !window.isDestroyed()
    && mainWindowDocuments.isCurrent(contents, document) && powerMonitor.getSystemIdleState(1) !== "locked"
    && desktopKeepAwakeController?.isPrivacyScreenActive() !== true && desktopRemoteDesktopHost?.state === undefined;
  if (!current()) return Status.UNAVAILABLE;
  const lifetime = new AbortController();
  const abort = () => lifetime.abort();
  const navigate = (_event: unknown, _url: string, inPlace: boolean, mainFrame: boolean) => { if (mainFrame && !inPlace) abort(); };
  contents.once("destroyed", abort);
  contents.once("render-process-gone", abort);
  contents.on("did-start-navigation", navigate);
  try {
    return await remoteDesktopConsentPrompt.request({
      document, peer: request.controllerDeviceId, purpose: request.purpose,
      signal: AbortSignal.any([request.signal, lifetime.signal]),
      current, focused: () => window.isFocused(), lookup: lookupController,
      publish: prompt => {
        if (!mainWindowDocuments.isCurrent(contents, document)) throw new Error("The confirmation document retired.");
        if (prompt) {
          if (window.isMinimized()) window.restore();
          window.show();
        }
        contents.send("joko:remote-desktop-consent:changed", prompt);
      },
      enable: async assertCurrent => (await setDesktopRemoteDesktopEnabled(true, assertCurrent)).enabled
    });
  } finally {
    contents.removeListener("destroyed", abort);
    contents.removeListener("render-process-gone", abort);
    contents.removeListener("did-start-navigation", navigate);
  }
}

async function desktopRemoteDesktopSnapshot(refreshWindowsSupport = false): Promise<DesktopRemoteDesktopSnapshot> {
  if (refreshWindowsSupport) {
    const generation = ++desktopRemoteDesktopWindowsSupportGeneration;
    const support = await desktopRemoteDesktopWindowsHost.readSupport();
    if (generation === desktopRemoteDesktopWindowsSupportGeneration) desktopRemoteDesktopWindowsSupport = support;
  }
  const permissions = await readDesktopRemoteDesktopPermissions() as DesktopRemoteDesktopPermissions;
  const enabled = requireDesktopRemoteDesktopSettings().get().enabled;
  const state = desktopRemoteDesktopHost?.state;
  const windowsSupportDiagnostic = desktopRemoteDesktopWindowsHost.diagnostic;
  const windowsSupport = {
    ...(desktopRemoteDesktopWindowsSupport === undefined ? {} : { windowsSupport: desktopRemoteDesktopWindowsSupport }),
    ...(windowsSupportDiagnostic === undefined ? {} : { windowsSupportDiagnostic })
  };
  return state === undefined
    ? Object.freeze({ enabled, active: false, controlling: false, permissions,
        ...windowsSupport })
    : Object.freeze({
        enabled,
        active: true,
        controlling: state.controlling,
        overlayVisible: desktopRemoteDesktopHost?.localNoticeVisible === true,
        controllerDeviceId: state.controllerDeviceId,
        displayId: state.displayId,
        permissions,
        ...windowsSupport
      });
}

async function setDesktopRemoteDesktopEnabled(
  enabled: boolean, beforePublish?: () => void
): Promise<DesktopRemoteDesktopSnapshot> {
  if (!beforePublish) remoteDesktopConsentPrompt.cancel();
  if (!enabled) desktopRemoteDesktopHost?.disconnect();
  await requireDesktopRemoteDesktopSettings().setEnabled(enabled, beforePublish);
  refreshTrayContextMenu();
  const snapshot = await desktopRemoteDesktopSnapshot();
  void broadcastDesktopRemoteDesktopSnapshot();
  return snapshot;
}

async function broadcastDesktopRemoteDesktopSnapshot(): Promise<void> {
  const generation = ++desktopRemoteDesktopBroadcastGeneration;
  const window = mainWindow;
  const contents = getLiveWebContents(window);
  if (window === undefined || contents === null) return;
  const occurrence = mainWindowDocuments.currentFor(contents);
  if (occurrence === undefined) {
    if (packagedSmoke) recordPackagedSmokeProgress("remote_desktop_snapshot_broadcast_retired_document_skipped");
    return;
  }
  const snapshot = await desktopRemoteDesktopSnapshot().catch(() => undefined);
  if (snapshot === undefined || generation !== desktopRemoteDesktopBroadcastGeneration) return;
  if (mainWindow !== window || window.isDestroyed() || contents.isDestroyed()
    || !mainWindowDocuments.isCurrent(contents, occurrence)) {
    if (packagedSmoke) recordPackagedSmokeProgress("remote_desktop_snapshot_broadcast_retired_document_skipped");
    return;
  }
  try { contents.send(DESKTOP_CHANNELS.remoteDesktopStateChanged, snapshot); }
  catch { /* The main Document retired while permissions were being inspected. */ }
}

function initializeDesktopDevicePeerAgentLifecycle(): void {
  if (desktopDevicePeerAgentLifecycle !== undefined) return;
  let terminalPort: ReturnType<typeof createAuditedDesktopDevicePeerTerminalPort> | undefined;
  let runtimeExecutables: ReturnType<typeof createAuditedDesktopDevicePeerRuntimeExecutables> | undefined;
  desktopDevicePeerAgentLifecycle = new DesktopDevicePeerAgentLifecycle({
    observeRetirement: packagedSmoke
      ? (stage) => recordPackagedSmokeProgress(`peer_agent_${stage}:${Date.now()}`)
      : undefined,
    async createExecutor(connection) {
      const runtimeRoot = resolveDesktopDevicePeerRuntimeRoot({
        packaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
        sourceDirectory
      });
      terminalPort ??= createAuditedDesktopDevicePeerTerminalPort({
        runtimeRoot,
        platform: process.platform,
        arch: process.arch,
        environment: process.env
      }).catch(error => { terminalPort = undefined; throw error; });
      runtimeExecutables ??= createAuditedDesktopDevicePeerRuntimeExecutables({
        runtimeRoot,
        electronExecutable: process.execPath,
        platform: process.platform,
        arch: process.arch,
        environment: process.env
      }).catch(error => { runtimeExecutables = undefined; throw error; });
      const [terminals, locatedExecutables] = await Promise.all([terminalPort, runtimeExecutables]);
      await settleCompleteExitOperations([...capturedDesktopRemoteDesktopHosts].map((host) => () => host.retire()));
      const settings = requireDesktopRemoteDesktopSettings();
      let remoteDesktop!: DesktopRemoteDesktopHost;
      const beforeCaptureClose = await createDesktopRemoteDesktopUdpRetirement({ connection,
        readAuthKey: () => readCredential(connection.profileId), readHostKey: () => readDesktopDevicePeerAgentRouteAuthorization(connection.profileId),
        current: () => isDesktopDevicePeerAgentAuthorityCurrent(connection) });
      const directory = createDesktopRemoteDesktopControllerDirectory({
        profileId: connection.profileId, serverId: connection.serverId, deviceId: connection.deviceId, origin: connection.origin, endpointPublicKey: connection.endpointPublicKey,
        current: () => isDesktopDevicePeerAgentAuthorityCurrent(connection), readAuthKey: () => readCredential(connection.profileId)
      });
      remoteDesktop = createDesktopRemoteDesktopMainHost({
        hidePrivateNotices: () => managedDocumentWatch?.notices.hide(),
        privacyCleared: restoreDesktopAppPresence,
        ...(desktopAwayGuard === undefined ? {} : { coverPrivacyLockFailure: desktopAwayGuard.coverLockFailure,
          awayGuard: desktopAwayGuard }),
        ...(linuxAwayGuard && { awayGuard: linuxAwayGuard }),
        ...(beforeCaptureClose === undefined ? {} : { beforeCaptureClose }),
        connectionsAllowed: () => !desktopRemoteDesktopWindowsSetupBusy,
        sourceDirectory,
        inputHandoff: desktopInputHandoffHost,
        settings,
        credentialsOwner: { profileId: connection.profileId, serverId: connection.serverId, deviceId: connection.deviceId },
        systemAudioMute: globalVoiceSystemAudio,
        appearance: () => ({ dark: desktopRemoteDesktopDark ?? nativeTheme.shouldUseDarkColors, locale: applicationMenuLocale }),
        controllerDirectory: directory,
        requestConsent: request => askDesktopRemoteDesktopConsent(request, () => directory.name(request.controllerDeviceId),
          () => desktopRemoteDesktopHost === remoteDesktop && !desktopRemoteDesktopWindowsSetupBusy && isDesktopDevicePeerAgentAuthorityCurrent(connection)),
        settingsNavigation: {
          nodeId: connection.serverId,
          open: async (link, controlled, signal) => {
            const window = mainWindow, document = currentMainWindowDocumentOccurrence(), contents = getLiveWebContents(window);
            if (!window || !document || !contents) return false;
            const current = () => controlled() && desktopRemoteDesktopHost === remoteDesktop && mainWindow === window
              && !window.isDestroyed() && mainWindowDocuments.isCurrent(contents, document) && !desktopRemoteDesktopWindowsSetupBusy
              && isDesktopDevicePeerAgentAuthorityCurrent(connection) && powerMonitor.getSystemIdleState(1) !== "locked";
            return remoteSettingsNavigation.open({ document, link, signal, current, publish: (id, value) => {
              if (!mainWindowDocuments.isCurrent(contents, document)) throw new Error("The original settings window retired.");
              if (value) {
                if (!current()) throw new Error("Settings navigation expired.");
                if (window.isMinimized()) window.restore();
                window.show();
              }
              contents.send("joko:remote-settings:offer", document, id, value);
            } });
          }
        },
        getMainWindow: () => mainWindow,
        changed: () => {
          if (desktopRemoteDesktopHost === remoteDesktop) {
            void broadcastDesktopRemoteDesktopSnapshot();
            refreshTrayContextMenu();
          }
        },
        retired: () => {
          capturedDesktopRemoteDesktopHosts.delete(remoteDesktop);
          if (desktopRemoteDesktopHost !== remoteDesktop) return;
          desktopRemoteDesktopHost = undefined;
          void broadcastDesktopRemoteDesktopSnapshot();
          refreshTrayContextMenu();
        }
      });
      capturedDesktopRemoteDesktopHosts.add(remoteDesktop);
      desktopRemoteDesktopHost = remoteDesktop;
      void broadcastDesktopRemoteDesktopSnapshot();
      const nativeAgents = await createDesktopHostedAgentDelegate({ connection, readAuthKey: readCredential,
        readHostKey: readDesktopDevicePeerAgentRouteAuthorization, isAuthorityCurrent: isDesktopDevicePeerAgentAuthorityCurrent
      }).catch(() => undefined);
      return new DesktopDevicePeerAgentExecutor({
        machineStatusAllowed: controllerDeviceId => isDesktopDevicePeerAgentAuthorityCurrent(connection) &&
          (controllerDeviceId === connection.deviceId || settings.get().enabled && !desktopRemoteDesktopWindowsSetupBusy),
        machineActivity: {
          idleSeconds: () => powerMonitor.getSystemIdleTime(),
          onBattery: () => powerMonitor.isOnBatteryPower(),
          runningTasks: async signal => (await readDesktopLocalWork(connection, signal)).runningTasks
        },
        desktopSetup: createDesktopSetupUpdatePort({ connection, current: () => isDesktopDevicePeerAgentAuthorityCurrent(connection),
          auto: requireDesktopUpdateAutoSettings, channel: requireDesktopUpdateChannelSettings, menu: () => desktopMenuBar,
          keepAwake: requireDesktopKeepAwakeCoordinator, translations: desktopRegionCapture?.translations,
          remoteDesktopEnabled: () => desktopRemoteDesktopSettings?.get().enabled,
          appearance: desktopSetupAppearance,
          window: createDesktopWindowSetupPort({ platform: process.platform, interaction: requireDesktopWindowInteractionSettings,
            receiptDirectory: join(app.getPath("userData"), "setup-settings-receipts"),
            close: requireDesktopMainWindowCloseSettings, canChangeClose: canApplyMainWindowClose,
            notifyInteraction: settings => broadcastDesktopWindowInteractionSettings([...applicationWindows(), ...liveInspectorWindows()], DESKTOP_CHANNELS.windowInteractionChanged, settings),
            notifyClose: settings => { mainWindowCloseController?.cancelPending(); broadcastDesktopMainWindowCloseSettings(settings); } }),
          notifyAuto: settings => broadcastDesktopUpdateSettings(applicationWindows(), DESKTOP_CHANNELS.updateAutoRelaunchSettingsChanged, settings),
          notifyChannel: broadcastDesktopUpdateChannelSettings }),
        ...(packagedSmoke ? { observeRetirement: (stage: string) => recordPackagedSmokeProgress(`peer_agent_${stage}:${Date.now()}`) } : {}),
        recentDirectoriesPath: join(
          app.getPath("userData"),
          "device-peer-agent",
          "recent-directories.json"
        ),
        terminals,
        runtimeExecutables: locatedExecutables,
        ...(nativeAgents === undefined ? {} : { nativeAgents }),
        remoteDesktop
      });
    },
    readAuthKey: readCredential,
    readRouteAuthorization: readDesktopDevicePeerAgentRouteAuthorization,
    readDefaultDeviceName: () => hostname().trim() || "Unknown Device",
    isAuthorityCurrent: isDesktopDevicePeerAgentAuthorityCurrent,
    recoverNativeAgents(connection, signal) {
      return probeDesktopHostedAgentDelegate({ connection, signal, readAuthKey: readCredential,
        readHostKey: readDesktopDevicePeerAgentRouteAuthorization, isAuthorityCurrent: isDesktopDevicePeerAgentAuthorityCurrent });
    }
  });
  reconcileDesktopDevicePeerAgentLifecycle();
}

function retireManagedDocumentWatches() {
  managedDocumentWatch?.abort.abort();
  managedDocumentWatch?.notices.clear();
  managedDocumentWatch = undefined;
}

function reconcileManagedDocumentWatches() {
  if (managedDocumentWatch?.current()) return;
  retireManagedDocumentWatches();
  const connection = managedOrchestratorConnection, window = mainWindow, occurrence = currentMainWindowDocumentOccurrence();
  if (!connection || !window || !occurrence || !isDesktopDevicePeerAgentAuthorityCurrent(connection)) return;
  const abort = new AbortController();
  const authority = managedDesktopHostAuthority(connection.profileId, connection.serverId, abort.signal);
  const current = () => !abort.signal.aborted && authority.isAuthorityCurrent(connection)
    && isDesktopDevicePeerAgentAuthorityCurrent(connection) && mainWindow === window && currentMainWindowDocumentOccurrence() === occurrence;
  const privateScreen = () => desktopKeepAwakeController?.isPrivacyScreenActive() === true
    || [...capturedDesktopRemoteDesktopHosts].some(host => host.privacyRequested);
  const notices = new DesktopSetupCredentialNotices({
    current, privateScreen,
    focused: () => window.isFocused() && !window.isMinimized(), chinese: () => applicationMenuLocale === "zh-CN",
    navigate: section => handleDesktopInboundOpenIntent({ kind: "settings", section }),
    prompt: ({ title, body, open, signal }) => {
      const chinese = applicationMenuLocale === "zh-CN";
      void dialog.showMessageBox(window, { title, message: body, signal, type: "question", cancelId: 1, defaultId: 1,
        buttons: chinese ? ["核对请求", "稍后"] : ["Review request", "Later"] })
        .then(result => { if (result.response === 0) open(); }).catch(() => {});
    },
    notify: ({ title, body, open, signal }) => {
      if (packagedSmoke || !Notification.isSupported()) return;
      const alert = new Notification({ title, body });
      signal.addEventListener("abort", () => { alert.removeListener("click", open); alert.close(); }, { once: true });
      alert.once("click", open);
      alert.show();
    }
  });
  managedDocumentWatch = { abort, current, notices };
  void watchDesktopSetupCredentialNotices(authority, notices).catch(() => notices.clear());
  void watchBrowserTaskFocus(authority, {
    documentId: occurrence, current, privateScreen,
    open: sessionId => handleDesktopInboundOpenIntent({ kind: "session", profileId: connection.profileId, sessionId })
  }).catch(() => undefined);
}

function reconcileDesktopDevicePeerAgentLifecycle(): void {
  reconcileManagedDocumentWatches();
  const connection = managedOrchestratorStatus.state === "ready"
    && managedOrchestratorConnection !== undefined
    && sameManagedOrchestratorConnection(
      managedOrchestratorStatus.connection,
      managedOrchestratorConnection
    )
    && isDesktopDevicePeerAgentAuthorityCurrent(managedOrchestratorConnection)
    ? managedOrchestratorConnection
    : undefined;
  if (desktopInputHandoffHost === undefined && connection !== undefined) {
    desktopInputHandoffHost = new DesktopInputHandoffHost({
      readAuthKey: readCredential,
      readHostKey: readDesktopDevicePeerAgentRouteAuthorization,
      isAuthorityCurrent: isDesktopDevicePeerAgentAuthorityCurrent,
      onClearTransientPaste: (requestId) => desktopRemoteDesktopHost?.retireHandoff(requestId)
    });
  }
  desktopInputHandoffHost?.setConnection(connection);
  if (desktopVoiceConversationHost === undefined && connection !== undefined) desktopVoiceConversationHost = new DesktopVoiceConversationHost({
    readAuthKey: readCredential, readHostKey: readDesktopDevicePeerAgentRouteAuthorization, isAuthorityCurrent: isDesktopDevicePeerAgentAuthorityCurrent,
    dictationActive: () => globalVoiceInputLease.snapshot().state !== "idle" });
  desktopVoiceConversationHost?.setConnection(connection);
  desktopDeviceSshHost.setConnection(connection);
  desktopDevicePeerAgentLifecycle?.setConnection(connection);
  if (desktopPersonalDevelopmentHost === undefined && connection !== undefined) {
    const versions = new DesktopPersonalDevelopmentVersions({ profileDirectory: app.getPath("userData"),
      schemaPath: app.isPackaged ? join(process.resourcesPath, "orchestrator-runtime", "node_modules", "@joko", "store", "dist", "schema.js")
        : resolve(sourceDirectory, "..", "..", "..", "packages", "store", "dist", "schema.js"),
      isMainWindowReady: () => mainWindow !== undefined && !mainWindow.isDestroyed() && !mainWindow.webContents.isLoadingMainFrame(),
      managedProcessId: () => managedOrchestratorRuntime?.processId,
      quitForHandoff: async () => {
        await stopManagedOrchestratorForCompleteExit();
        desktopPersonalVersionQuitHandoffPending = true;
        let handedOff = false;
        try { handedOff = await requestDesktopQuitHandoff({ app, onQuitBlocked: subscribeDesktopQuitBlocked }); }
        finally { desktopPersonalVersionQuitHandoffPending = false; }
        if (!handedOff) {
          quitting = false; await recoverManagedOrchestratorAfterUpdateApplyFailure();
          throw new Error("Personal version quit handoff was blocked.");
        }
      } });
    desktopPersonalDevelopmentHost = new DesktopPersonalDevelopmentHost({ versions, readAuthKey: readCredential,
      readHostKey: readDesktopDevicePeerAgentRouteAuthorization, isAuthorityCurrent: isDesktopDevicePeerAgentAuthorityCurrent });
  }
  desktopPersonalDevelopmentHost?.setConnection(connection);
}

async function readDesktopLocalWork(
  connection: DesktopManagedOrchestratorConnection,
  signal: AbortSignal,
  owner = managedOrchestratorRuntime
) {
  if (!owner || !isDesktopDevicePeerAgentAuthorityCurrent(connection)) throw new Error("Local machine activity is unavailable.");
  return withManagedDesktopHostAuthority({
    connection, signal, readAuthKey: readCredential, readDesktopHostAuthKey: () => owner.readDesktopHostAuthKey(),
    isAuthorityCurrent: candidate => owner === managedOrchestratorRuntime && isDesktopDevicePeerAgentAuthorityCurrent(candidate)
  }, transport => createClient(DevicePeerService, transport).readLocalMachineTaskCount({}, { signal }));
}

function isDesktopDevicePeerAgentAuthorityCurrent(
  candidate: DesktopManagedOrchestratorConnection
): boolean {
  const runtime = managedOrchestratorRuntime;
  return !quitting
    && !desktopUpdateLifecycleDisposed
    && !managedOrchestratorExitFence.shutdownStarted
    && runtime !== undefined
    && managedOrchestratorStatus.state === "ready"
    && managedOrchestratorConnection !== undefined
    && sameManagedOrchestratorConnection(managedOrchestratorStatus.connection, candidate)
    && sameManagedOrchestratorConnection(managedOrchestratorConnection, candidate)
    && sameManagedOrchestratorConnection(runtime.connection, candidate);
}

async function readDesktopDevicePeerAgentRouteAuthorization(
  profileId: string
): Promise<string | undefined> {
  const runtime = managedOrchestratorRuntime;
  const connection = managedOrchestratorConnection;
  if (runtime === undefined || connection === undefined || connection.profileId !== profileId
    || !isDesktopDevicePeerAgentAuthorityCurrent(connection)
    || !sameManagedOrchestratorConnection(runtime.connection, connection)) return undefined;
  try {
    return runtime.readDesktopHostAuthKey();
  } catch {
    return undefined;
  }
}

function syncManagedExtensionHostLocale(): void {
  const runtime = managedOrchestratorRuntime, locale = managedExtensionHostLocale;
  if (!runtime || !locale || !isDesktopDevicePeerAgentAuthorityCurrent(runtime.connection)) return;
  const sequence = ++managedExtensionHostLocaleSequence;
  const isCurrent = () => managedOrchestratorRuntime === runtime && managedExtensionHostLocaleSequence === sequence
    && isDesktopDevicePeerAgentAuthorityCurrent(runtime.connection);
  const publish = () => publishManagedExtensionHostLocale({ runtime, locale, sequence, isCurrent, readAuthKey: readCredential });
  void publish().catch(() => {
    if (!isCurrent()) return;
    setTimeout(() => { void publish().catch(() => undefined); }, 500).unref();
  });
}

function disposeDesktopUpdateLifecycle(): void {
  desktopUpdateLifecycleDisposed = true;
  desktopUpdateStartupPhase = undefined;
  desktopUpdateAutoRelaunchPolicy?.dispose();
  desktopUpdateAutoRelaunchPolicy = undefined;
  desktopUpdateService?.dispose();
}

async function performDesktopCompleteExit(): Promise<void> {
  try {
    // Raising the fence even without a current child covers disabled/remote
    // authority and prevents a concurrent managed initialization during quit.
    await stopManagedOrchestratorForCompleteExit();
  } catch {
    quitting = false;
    await recoverManagedOrchestratorAfterUpdateApplyFailure().catch(() => undefined);
    reconcileDesktopDevicePeerAgentLifecycle();
    reportDesktopCompleteExitFailure("orchestrator-shutdown-failed");
    return;
  }

  let handedOff = false;
  desktopCompleteExitQuitHandoffPending = true;
  try {
    handedOff = await requestDesktopQuitHandoff({
      app,
      onQuitBlocked: subscribeDesktopQuitBlocked
    });
  } finally {
    desktopCompleteExitQuitHandoffPending = false;
  }
  if (handedOff) return;

  // before-quit raises this before renderer beforeunload can cancel app.quit.
  // Clear it before recovery so the exit fence and managed authority restart.
  quitting = false;
  await recoverManagedOrchestratorAfterUpdateApplyFailure().catch(() => undefined);
  reportDesktopCompleteExitFailure("quit-handoff-failed");
}

function reportDesktopCompleteExitFailure(
  reason: "orchestrator-shutdown-failed" | "quit-handoff-failed"
): void {
  const orchestratorShutdownFailed = reason === "orchestrator-shutdown-failed";
  process.stderr.write(orchestratorShutdownFailed
    ? "JOKO_DESKTOP_MANAGED_ORCHESTRATOR_STOP_FAILED\n"
    : "JOKO_DESKTOP_QUIT_HANDOFF_FAILED\n");
  showMainWindow();
  if (mainWindow === undefined || mainWindow.isDestroyed()) return;
  const chinese = applicationMenuLocale === "zh-CN";
  void dialog.showMessageBox(mainWindow, {
    type: "error",
    title: chinese ? "Joko 未能退出" : "Joko could not quit",
    message: chinese ? (orchestratorShutdownFailed ? "Joko 未能安全完成退出准备。" : "有窗口尚未关闭。") : orchestratorShutdownFailed
      ? "Joko could not safely finish preparing to quit."
      : "A window did not finish closing.",
    detail: chinese ? (orchestratorShutdownFailed
      ? "正在使用的输入或本地服务未能安全停止。请解决问题后重试完整退出。"
      : "Joko 已保留打开的窗口并重启本地服务。请保存或舍弃未完成的修改后重试完整退出。") : orchestratorShutdownFailed
      ? "Joko was kept open because an active input or local service could not be stopped safely. Resolve the reported issue, then retry complete exit."
      : "Joko was kept open and the local Joko service was restarted. Save or discard pending work, then retry complete exit."
  });
}

function requireDesktopUpdateService(): DesktopUpdateService {
  if (desktopUpdateService === undefined) throw new Error("Desktop update service is not initialized.");
  return desktopUpdateService;
}

function reportNativeSaveFinalization(owner: BrowserWindow | undefined, receipt: UserSelectedFileReceipt): void {
  if (!receipt.directorySyncFailed && !receipt.temporaryCleanupFailed) return;
  const chinese = applicationMenuLocale === "zh-CN";
  const details = [
    ...(receipt.directorySyncFailed ? [chinese ? "Joko 无法确认目标目录的最后一次同步。" : "Joko could not confirm the final directory sync."] : []),
    ...(receipt.temporaryCleanupFailed ? [chinese ? "Joko 无法清理此次保存的临时文件。" : "Joko could not clean up the temporary file used for this save."] : [])
  ];
  const options: MessageBoxOptions = {
    type: "warning",
    message: chinese ? "文件已保存" : "File saved",
    detail: details.join("\n")
  };
  void Promise.resolve().then(() => owner === undefined || owner.isDestroyed()
    ? dialog.showMessageBox(options)
    : dialog.showMessageBox(owner, options)).catch(() => undefined);
}

async function stopManagedOrchestratorForUpdateApply(): Promise<void> {
  try {
    await stopManagedOrchestratorForCompleteExit();
    // Only the post-stop driver call owns an actual native quit handoff.
    desktopUpdateNativeInstallQuitHandoffPending = true;
  } catch (error) {
    desktopUpdateNativeInstallQuitHandoffPending = false;
    await recoverManagedOrchestratorAfterUpdateApplyFailure().catch(() => undefined);
    reconcileDesktopDevicePeerAgentLifecycle();
    throw error;
  }
}

async function stopManagedOrchestratorForCompleteExit(): Promise<void> {
  globalVoiceExitAdmissionClosed = true;
  globalVoiceSystemAudioOwner = undefined;
  retireManagedDocumentWatches();
  // The private node must remain reachable until capture UDP retirement is
  // acknowledged; closing it concurrently could strand an allocated socket.
  const mediaRetirement = settleCompleteExitOperations([
    () => desktopDevicePeerAgentLifecycle?.stop() ?? Promise.resolve(),
    () => settleCompleteExitOperations([...capturedDesktopRemoteDesktopHosts].map((host) => () => host.retire()))
  ]);
  await settleCompleteExitOperations([
    cancelGlobalVoiceForExit,
    () => mediaRetirement,
    closeDesktopRemoteDesktopClipboardWriter,
    async () => { await mediaRetirement; await managedOrchestratorExitFence.stop(); },
    stopDedicatedHardwareForQuitHandoff,
    stopNativeGamepadForQuitHandoff,
    () => desktopMenuBar?.suspend("quit") ?? Promise.resolve(),
    () => externalTextInsertionCoordinator.waitForIdle(),
    () => globalVoiceSystemAudio.releaseAll().catch(() => undefined)
  ]);
}

async function recoverManagedOrchestratorAfterUpdateApplyFailure(): Promise<void> {
  const nativeInstallQuitWasPending = desktopUpdateNativeInstallQuitHandoffPending;
  desktopUpdateNativeInstallQuitHandoffPending = false;
  if (nativeInstallQuitWasPending) quitting = false;
  if (quitting || desktopUpdateLifecycleDisposed) return;
  recoverNativeGamepadAfterQuitFailure();
  desktopMenuBar?.resume("quit");
  await recoverDedicatedHardwareAfterQuitFailure();
  managedOrchestratorExitFence.releaseForRecovery();
  globalVoiceExitAdmissionClosed = false;
  if (nativeInstallQuitWasPending) showMainWindow();
  if (managedOrchestratorStatus.state === "disabled") return;
  managedOrchestratorConnection = undefined;
  managedOrchestratorStatus = { state: "retryableError", reason: "serviceUnavailable" };
  reconcileDesktopDevicePeerAgentLifecycle();
  await beginManagedOrchestratorInitialization(true, true);
}

function subscribeDesktopQuitBlocked(listener: () => void): () => void {
  desktopQuitBlockedListeners.add(listener);
  return () => desktopQuitBlockedListeners.delete(listener);
}

function notifyDesktopQuitBlocked(): void {
  for (const listener of [...desktopQuitBlockedListeners]) {
    try {
      listener();
    } catch {
      // A failed quit observer cannot force a dirty renderer to unload.
    }
  }
}

function parseDesktopSaveFileRequest(value: unknown): DesktopSaveFileRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Native file save requires an exact request object.");
  }
  const candidate = value as Record<string, unknown>;
  if (Object.keys(candidate).sort().join(",") !== "bytes,mediaType,name" ||
    typeof candidate["name"] !== "string" ||
    candidate["name"].length < 1 || candidate["name"].length > 255 ||
    candidate["name"].trim() !== candidate["name"] ||
    /[\u0000-\u001f\u007f<>:"\/\\|?*]/u.test(candidate["name"]) ||
    typeof candidate["mediaType"] !== "string" ||
    candidate["mediaType"].length < 1 || candidate["mediaType"].length > 255 ||
    /[\u0000-\u001f\u007f]/u.test(candidate["mediaType"]) ||
    !(candidate["bytes"] instanceof Uint8Array) ||
    candidate["bytes"].byteLength > MAXIMUM_NATIVE_FILE_BYTES) {
    throw new TypeError("Native file save request fields are invalid.");
  }
  return {
    name: candidate["name"],
    mediaType: candidate["mediaType"],
    bytes: new Uint8Array(candidate["bytes"])
  };
}

function desktopFileExtension(name: string): string | undefined {
  const separator = name.lastIndexOf(".");
  if (separator <= 0 || separator === name.length - 1) return undefined;
  const extension = name.slice(separator + 1);
  return /^[a-z0-9]{1,24}$/iu.test(extension) ? extension : undefined;
}

function installMicrophoneLifecycle(): void {
  if (microphoneLifecycleInstalled) return;
  microphoneLifecycleInstalled = true;
  const broadcast = (reason: "system-suspend" | "screen-lock"): void => {
    globalVoiceNativeShortcut.releaseActiveTrigger();
    waylandVoice?.release();
    desktopVoiceConversationHost?.retireAll();
    for (const window of applicationWindows()) {
      const contents = window.webContents;
      if (!contents.isDestroyed() && isTrustedApplicationContents(contents)) contents.send(DESKTOP_CHANNELS.microphoneRelease, reason);
    }
  };
  const onSuspend = (): void => broadcast("system-suspend");
  const onLockScreen = (): void => broadcast("screen-lock");
  powerMonitor.on("suspend", onSuspend);
  powerMonitor.on("lock-screen", onLockScreen);
  app.once("quit", () => {
    powerMonitor.removeListener("suspend", onSuspend);
    powerMonitor.removeListener("lock-screen", onLockScreen);
    microphoneLifecycleInstalled = false;
  });
}

function installProviderModelPowerLifecycle(): void {
  if (providerModelPowerLifecycleInstalled) return;
  providerModelPowerLifecycleInstalled = true;
  const onResume = (): void => providerModelRefreshHostLifecycle.systemResumed();
  const onUnlock = (): void => providerModelRefreshHostLifecycle.screenUnlocked();
  powerMonitor.on("resume", onResume);
  powerMonitor.on("unlock-screen", onUnlock);
  app.once("quit", () => {
    powerMonitor.removeListener("resume", onResume);
    powerMonitor.removeListener("unlock-screen", onUnlock);
    providerModelPowerLifecycleInstalled = false;
  });
}

function broadcastProviderModelRefreshLifecycle(
  hint: "system-resume" | "screen-unlock" | "meaningful-foreground"
): void {
  const contents = mainWindow?.webContents;
  if (contents === undefined || contents.isDestroyed()) return;
  contents.send(DESKTOP_CHANNELS.providerModelRefreshLifecycle, hint);
}

function desktopMicrophonePermissionSnapshot(): { readonly status: "granted" | "denied" | "prompt" | "unknown" } {
  if (process.platform !== "darwin" && process.platform !== "win32") return { status: "unknown" };
  try {
    return { status: mapDesktopMicrophonePermissionStatus(systemPreferences.getMediaAccessStatus("microphone")) };
  } catch {
    return { status: "unknown" };
  }
}

async function openDesktopMicrophoneSettings(): Promise<boolean> {
  const url = process.platform === "darwin"
    ? "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"
    : process.platform === "win32"
      ? "ms-settings:privacy-microphone"
      : undefined;
  if (url === undefined) return false;
  await shell.openExternal(url);
  return true;
}

function requestingUrlFromPermissionDetails(details: unknown, fallback = ""): string {
  if (typeof details !== "object" || details === null || Array.isArray(details)) return fallback;
  const requestingUrl = (details as Record<string, unknown>)["requestingUrl"];
  if (typeof requestingUrl === "string") return requestingUrl;
  const securityOrigin = (details as Record<string, unknown>)["securityOrigin"];
  return typeof securityOrigin === "string" ? securityOrigin : fallback;
}

function bindDesktopPageSearchResults(contents: WebContents): Map<number, number> {
  const existing = pageSearchTokensByContents.get(contents);
  if (existing !== undefined) return existing;
  const tokens = new Map<number, number>();
  pageSearchTokensByContents.set(contents, tokens);
  if (!pageSearchResultBindings.has(contents)) {
    pageSearchResultBindings.add(contents);
    contents.on("found-in-page", (_event, result) => {
      const requestToken = tokens.get(result.requestId);
      if (requestToken === undefined || contents.isDestroyed() ||
        !Number.isSafeInteger(result.requestId) || result.requestId < 0 ||
        !Number.isSafeInteger(result.matches) || result.matches < 0 ||
        !Number.isSafeInteger(result.activeMatchOrdinal) || result.activeMatchOrdinal < 0) return;
      const projection: DesktopPageSearchResult = {
        requestId: result.requestId,
        requestToken,
        matches: result.matches,
        activeMatchOrdinal: result.activeMatchOrdinal,
        finalUpdate: result.finalUpdate
      };
      contents.send(DESKTOP_CHANNELS.pageSearchResult, projection);
      if (result.finalUpdate) tokens.delete(result.requestId);
    });
    contents.once("destroyed", () => {
      tokens.clear();
      pageSearchTokensByContents.delete(contents);
      pageSearchResultBindings.delete(contents);
    });
  }
  return tokens;
}

function getNativeFileClipboard(): NativeFileClipboard {
  return nativeFileClipboard ??= new NativeFileClipboard({ directory: join(app.getPath("userData"), "clipboard-files"), platform: process.platform });
}

function initializeRegionCapture(): void {
  desktopRegionCapture = new DesktopRegionCapture({
    fileClipboard: getNativeFileClipboard,
    windowLayout: async () => getNativeFrontmostHelper()?.captureWindowLayout?.(),
    entryUrl: () => new URL("./region-capture.html", navigationPolicy.developmentUrl ?? DESKTOP_APP_ENTRY_URL).href,
    preload: join(sourceDirectory, "region-capture-preload.cjs"),
    translations: new ScreenshotTranslationStore(join(app.getPath("userData"), "screenshot-translation.json")),
    locale: () => applicationMenuLocale === "zh-CN" ? "zh-CN" : "en",
    dark: () => nativeTheme.shouldUseDarkColors,
    canStopByShortcut: () => registeredRegionCaptureShortcut !== undefined,
    installResources: partition => {
      const developmentUrl = navigationPolicy.developmentUrl;
      if (developmentUrl === undefined) {
        partition.protocol.handle(DESKTOP_APP_SCHEME, async request => {
          const url = new URL(request.url);
          const resource = request.method === "GET" && url.search === "" && url.hash === ""
            && (url.pathname === "/region-capture.html" || url.pathname.startsWith("/assets/"))
            ? resolvePackagedAppResource(request.url, navigationPolicy) : undefined;
          if (resource === undefined) return new Response(null, { status: 404 });
          const response = await net.fetch(pathToFileURL(resource).href, { bypassCustomProtocolHandlers: true });
          return securePackagedAppScriptResponse(response, resource);
        });
      }
      partition.webRequest.onBeforeRequest((request, reply) => {
        const url = new URL(request.url);
        const local = developmentUrl === undefined ? url.protocol === `${DESKTOP_APP_SCHEME}:` && url.hostname === "app"
          : url.origin === new URL(developmentUrl).origin;
        reply({ cancel: !local && url.protocol !== "blob:" });
      });
    },
    node: () => currentMainWindowDocumentOccurrence() === desktopRegionCaptureOwner?.documentOccurrence ? desktopRegionCaptureOwner : undefined,
    deliver: (owner, file) => {
      const window = mainWindow;
      if (window === undefined || window.isDestroyed() || quitting || currentMainWindowDocumentOccurrence() !== owner.documentOccurrence
        || desktopRegionCaptureOwner?.owner !== owner.owner || trustedApplicationWindowForContents(window.webContents) !== window) return false;
      window.webContents.send("joko:region-capture:attachment", { ...file, ...owner });
      showWindowFromTray(window);
      return true;
    }
  });
  desktopRegionCapture.register(ipcMain);
  configureRegionCaptureShortcut();
}

function unregisterRegionCaptureShortcut(): void {
  if (registeredRegionCaptureShortcut !== undefined) globalShortcut.unregister(registeredRegionCaptureShortcut);
  registeredRegionCaptureShortcut = undefined;
}

function configureRegionCaptureShortcut(): boolean {
  const accelerator = selectedRegionCaptureShortcut === undefined
    ? process.platform === "darwin" ? "Control+Shift+A" : "Alt+Shift+A" : selectedRegionCaptureShortcut;
  if (desktopRegionCapture === undefined || accelerator === null || applicationMenuConfigurationState.snapshot().configuration.shortcutRecording
    || process.platform === "linux" && selectedRegionCaptureShortcut === undefined
    || packagedSmoke || externalPackagedE2e || quitting) {
    unregisterRegionCaptureShortcut();
    return accelerator === null;
  }
  if (accelerator === registeredRegionCaptureShortcut) return true;
  unregisterRegionCaptureShortcut();
  try {
    if (!globalShortcut.register(accelerator, () => { void desktopRegionCapture?.begin().catch(() => undefined); })) return false;
    registeredRegionCaptureShortcut = accelerator;
    return true;
  } catch { return false; }
}

function registerIpc(): void {
  registerDesktopExtensionForms({ assertSource: assertTrustedIpcSender, focused: assertFocusedTrustedIpcSender,
    authority: (event, serverId, signal) => {
      const managed = managedOrchestratorStatus;
      if (managed.state !== "ready" || managed.connection.serverId !== serverId) throw new Error("The managed Desktop service is unavailable.");
      const contents = event.sender;
      if (contents !== mainWindow?.webContents) {
        const owner = partnerWindows.get(contents)?.owner ?? extensionWindowIdsByContents.get(contents) ?? sessionWindows.ownerForContents(contents);
        if (owner?.profileId !== managed.connection.profileId || "serverId" in owner && owner.serverId !== serverId) throw new Error("The foreground window belongs to a different connection.");
      }
      return managedDesktopHostAuthority(managed.connection.profileId, serverId, signal);
    } });
  ipcMain.handle("joko:project-configuration-preview", (event, profileId: unknown, backend: unknown, files: unknown, scripts: unknown) => {
    assertTrustedIpcSender(event);
    const node = managedOrchestratorStatus;
    if (quitting || node.state !== "ready" || node.connection.profileId !== profileId || !nativeFileActionScope(event).isCurrent()) {
      throw new Error("Project configuration conversion requires the current desktop-managed node.");
    }
    return planProjectConfigurationConversion(backend, files, scripts);
  });
  ipcMain.handle("joko:performance-recording", async (event, command: unknown, profileId: unknown) => {
    assertTrustedIpcSender(event);
    if (typeof profileId !== "string" || profileId.length === 0 || profileId.length > 512) throw new TypeError("Invalid performance recording owner.");
    const contents = event.sender;
    const scope = nativeFileActionScope(event);
    const pid = contents.getOSProcessId();
    const source = { id: scope.id, owner: profileId, pid, main: mainWindow?.webContents === contents,
      isCurrent: () => scope.isCurrent() && contents.getOSProcessId() === pid, destroyed: () => contents.isDestroyed() };
    if (command === "retire") {
      desktopPerformanceRecording.retire(source);
      return "idle";
    }
    if (await readCredential(profileId) === undefined || !scope.isCurrent()) throw new Error("The performance recording owner is unavailable.");
    switch (command) {
      case "start":
        assertFocusedTrustedIpcSender(event);
        await desktopPerformanceRecording.start(source);
        break;
      case "stop": await desktopPerformanceRecording.stop(source); break;
      case "reveal": desktopPerformanceRecording.reveal(source); break;
      case "state": break;
      default: throw new TypeError("Invalid performance recording command.");
    }
    return desktopPerformanceRecording.state(source);
  });
  const closeLocalAsr = registerLocalAsr(ipcMain, {
    directory: app.getPath("userData"),
    assertSource(event) {
      if (quitting) throw new Error("The speech service is shutting down.");
      assertTrustedIpcSender(event);
    },
    hasProfile: async id => await readCredential(id) !== undefined,
    watchProfileChanges(listener) {
      credentialChangeListeners.add(listener);
      return () => { credentialChangeListeners.delete(listener); };
    }
  });
  app.once("will-quit", () => { void closeLocalAsr(); });
  registerDesktopSpeakerIpc(ipcMain, {
    directory: () => app.getPath("userData"),
    assertSource: event => {
      if (quitting) throw new Error("The voice filter is shutting down.");
      assertTrustedIpcSender(event);
    },
    hasProfile: async profileId => await readCredential(profileId) !== undefined,
    storageAvailable: secureStorageAvailable,
    encrypt: text => safeStorage.encryptString(text),
    decrypt: ciphertext => safeStorage.decryptString(ciphertext)
  });
  ipcMain.handle("joko:region-capture:configure", (event, occurrence: unknown, owner: unknown, accelerator: unknown) => {
    if (desktopRegionCapture === undefined || quitting
      || !(owner === null || typeof owner === "string" && owner.length >= 1 && owner.length <= 4096)
      || !(accelerator === null || typeof accelerator === "string" && accelerator.length <= 96
        && /^(?:(?:Ctrl|Control|Alt|Command|CommandOrControl|Super|Meta|Shift)\+){1,4}[\x20-\x7e]+$/u.test(accelerator))) {
      throw new Error("Screen capture configuration is unavailable or invalid.");
    }
    const documentOccurrence = assertCurrentMainApplicationDocumentSender(event, occurrence);
    if (desktopRegionCaptureOwner && (desktopRegionCaptureOwner.owner !== owner
      || desktopRegionCaptureOwner.documentOccurrence !== documentOccurrence)) desktopRegionCapture.closeDetached();
    desktopRegionCaptureOwner = owner === null ? undefined : { documentOccurrence, owner };
    selectedRegionCaptureShortcut = accelerator;
    return configureRegionCaptureShortcut();
  });
  ipcMain.handle("joko:region-capture:compose", async (event, occurrence: unknown, owner: unknown, draftKey: unknown) => {
    if (!desktopRegionCapture || quitting || process.platform !== "darwin" && process.platform !== "win32"
      || typeof owner !== "string" || !owner || typeof draftKey !== "string" || !draftKey || draftKey.length > 256) return false;
    const documentOccurrence = assertCurrentMainApplicationDocumentSender(event, occurrence);
    if (desktopRegionCaptureOwner?.owner !== owner || desktopRegionCaptureOwner.documentOccurrence !== documentOccurrence) return false;
    assertFocusedTrustedIpcSender(event);
    return desktopRegionCapture.begin({ owner, draftKey });
  });
  ipcMain.handle("joko:region-capture:start", async (event, occurrence: unknown) => {
    if (desktopRegionCapture === undefined || quitting) {
      throw new Error("Screen capture is unavailable.");
    }
    assertCurrentMainApplicationDocumentSender(event, occurrence);
    await desktopRegionCapture.begin();
  });
  desktopLinkspan.register();
  desktopMcpApps.register();
  desktopExtensionOAuth.register();
  let browserReviewOpen = false;
  ipcMain.handle(DESKTOP_CHANNELS.reviewBrowserHost, async (event, occurrence: unknown, serverId: unknown, reviewId: unknown) => {
    assertCurrentMainApplicationDocumentSender(event, occurrence);
    const owner = assertFocusedTrustedIpcSender(event);
    if (browserReviewOpen || typeof serverId !== "string" || serverId !== managedOrchestratorConnection?.serverId
      || typeof reviewId !== "string" || !/^[0-9a-f-]{36}$/u.test(reviewId)) throw new Error("Invalid browser host review.");
    browserReviewOpen = true;
    try {
      await withLocalDesktopHostTransport(event, occurrence, (transport, signal, _origin, assertCurrent) =>
        reviewBrowserHost(transport, reviewId, signal, () => {
          assertCurrent();
          assertFocusedTrustedIpcSender(event);
        }, async review => {
          const answer = await dialog.showMessageBox(owner, { ...browserHostReviewDialog(review, applicationMenuLocale === "zh-CN"), signal });
          return answer.response === 0;
        }));
    } finally { browserReviewOpen = false; }
  });
  ipcMain.handle(DESKTOP_CHANNELS.localAgentsList, (event, occurrence: unknown) =>
    withLocalDesktopAgentManagement(event, occurrence, async (rpc, signal, origin) =>
      ({ origin, applications: await rpc.listDesktopLocalAgents({}, { signal }) })));
  ipcMain.handle(DESKTOP_CHANNELS.localAgentsReview, (event, occurrence: unknown, requestId: unknown) => {
    if (typeof requestId !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(requestId)) throw new TypeError("The local application request ID is invalid.");
    const document = assertCurrentMainApplicationDocumentSender(event, occurrence);
    assertFocusedTrustedIpcSender(event);
    return withLocalDesktopAgentManagement(event, occurrence, (rpc, signal, origin, assertCurrent) =>
      localAgentReview.review(document, requestId, rpc, signal, () => {
        assertCurrent();
        assertFocusedTrustedIpcSender(event);
      }, (nonce, request) => event.sender.send(DESKTOP_CHANNELS.localAgentsPrompt, document, nonce, request, origin)));
  });
  ipcMain.handle(DESKTOP_CHANNELS.localAgentsAnswer, (event, occurrence: unknown, nonce: unknown, choice: unknown) => {
    const document = assertCurrentMainApplicationDocumentSender(event, occurrence);
    if (typeof nonce !== "string") throw new TypeError("Invalid local application decision.");
    if (choice !== undefined && (!mainWindow?.isFocused() || powerMonitor.getSystemIdleState(1) === "locked")) {
      localAgentReview.answer(document, nonce, undefined);
      return false;
    }
    return localAgentReview.answer(document, nonce, choice);
  });
  ipcMain.handle(DESKTOP_CHANNELS.localAgentsSetVisibleSessions, (event, occurrence: unknown, grantId: unknown, enabled: unknown) => {
    if (typeof grantId !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(grantId)) throw new TypeError("The local application grant ID is invalid.");
    if (typeof enabled !== "boolean") throw new TypeError("The visible sessions preference must be a boolean.");
    assertFocusedTrustedIpcSender(event);
    return withLocalDesktopAgentManagement(event, occurrence, async (rpc, signal) => {
      await rpc.setDesktopLocalAgentVisibleSessions({ grantId, createVisibleSessions: enabled }, { signal });
    });
  });
  ipcMain.handle(DESKTOP_CHANNELS.localAgentsRevoke, (event, occurrence: unknown, grantId: unknown) => {
    if (typeof grantId !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(grantId)) throw new TypeError("The local application grant ID is invalid.");
    assertFocusedTrustedIpcSender(event);
    return withLocalDesktopAgentManagement(event, occurrence, async (rpc, signal) => {
      await rpc.revokeDesktopLocalAgentAccess({ grantId }, { signal });
    });
  });
  ipcMain.handle(DESKTOP_CHANNELS.codeHostLoginStatus, (event, occurrence: unknown, value: unknown) => {
    const document = assertCurrentMainApplicationDocumentSender(event, occurrence);
    return desktopCodeHostLogin.status(document, parseDesktopCodeHostLoginScope(value), () => {
      assertCurrentMainApplicationDocumentSender(event, document);
    });
  });
  ipcMain.handle(DESKTOP_CHANNELS.codeHostLoginStart, (event, occurrence: unknown, value: unknown) => {
    assertFocusedTrustedIpcSender(event);
    const document = assertCurrentMainApplicationDocumentSender(event, occurrence);
    return desktopCodeHostLogin.start(document, parseDesktopCodeHostLoginScope(value), () => {
      assertCurrentMainApplicationDocumentSender(event, document);
    });
  });
  ipcMain.handle(DESKTOP_CHANNELS.codeHostLoginCancel, (event, occurrence: unknown, value: unknown) => {
    const document = assertCurrentMainApplicationDocumentSender(event, occurrence);
    desktopCodeHostLogin.cancel(document, parseDesktopCodeHostLoginScope(value));
  });
  ipcMain.handle("joko:voice-conversation:control", async (event, occurrence: unknown, serverId: unknown, bytes: unknown) => {
    assertTrustedIpcSender(event);
    if (typeof occurrence !== "string" || !mainWindowDocuments.isCurrent(event.sender, occurrence)
      || typeof serverId !== "string" || !(bytes instanceof Uint8Array) || bytes.byteLength > 128 * 1024 || !desktopVoiceConversationHost) throw new Error("Local voice host is unavailable.");
    const assertDocument = () => { assertTrustedIpcSender(event); if (quitting || !mainWindowDocuments.isCurrent(event.sender, occurrence)) throw new Error("Voice document retired."); };
    const windowId = `desktop-${event.sender.id}-${occurrence}`;
    let documents = desktopVoiceDocuments.get(event.sender);
    if (!documents) {
      documents = new Set(); desktopVoiceDocuments.set(event.sender, documents);
      const retire = () => { for (const id of documents!) desktopVoiceConversationHost?.retireWindow(id); documents!.clear(); };
      event.sender.once("destroyed", retire); event.sender.on("render-process-gone", retire);
      event.sender.on("did-start-navigation", (_navigation, _url, inPlace, mainFrame) => { if (mainFrame && !inPlace) retire(); });
    }
    documents.add(windowId);
    return desktopVoiceConversationHost.request(serverId, windowId, bytes, assertDocument);
  });
  ipcMain.handle("joko:provider-sharing:export-roster", async (event, occurrence: unknown, profileId: unknown, serverId: unknown,
    requestId: unknown, shareId: unknown) => {
    const document = assertLocalSharingOwner(event, occurrence, profileId, serverId);
    assertFocusedTrustedIpcSender(event);
    const owner = trustedApplicationWindowForContents(event.sender);
    if (!owner || typeof requestId !== "string" || typeof shareId !== "string" || !shareId.trim() || shareId.length > 256) {
      throw new Error("Invalid roster export request.");
    }
    const scope = nativeFileActionScope(event);
    const target = JSON.stringify([profileId, serverId, shareId]);
    const replay = rosterExports.replay(scope, requestId, target);
    if (replay !== undefined) return replay;
    const abort = new AbortController();
    const result = withLocalDesktopHostTransport(event, document, async (transport, signal, _origin, assertCurrent) => {
      const rpc = createClient(ProviderSharingService, transport);
      const receipt = await exportProviderShareRoster(shareId,
        async () => (await rpc.listProviderShares({}, { signal: AbortSignal.any([signal, abort.signal]) })).owned,
        async defaultPath => {
          const choice = await dialog.showSaveDialog(owner, { defaultPath, filters: [{ name: "CSV", extensions: ["csv"] }] });
          return choice.canceled ? undefined : choice.filePath;
        }, () => {
          abort.signal.throwIfAborted();
          assertCurrent();
          if (!scope.isCurrent()) throw new Error("The export window changed.");
        });
      if (!receipt) return false;
      if (scope.isCurrent()) reportNativeSaveFinalization(owner, receipt);
      return true;
    });
    rosterExports.add(scope, requestId, target, abort, result);
    return result;
  });
  ipcMain.handle("joko:provider-sharing:cancel-roster", (event, occurrence: unknown, requestId: unknown) => {
    assertCurrentMainApplicationDocumentSender(event, occurrence);
    const scope = nativeFileActionScopes.get(event.sender);
    if (scope && typeof requestId === "string") rosterExports.cancel(scope.id, requestId);
  });
  ipcMain.handle("joko:provider-sharing:received-notes", async (event, occurrence: unknown, profileId: unknown, serverId: unknown, bytes: unknown) => {
    const document = assertLocalSharingOwner(event, occurrence, profileId, serverId);
    if (!(bytes instanceof Uint8Array) || bytes.byteLength > 4096) throw new Error("Invalid local note request.");
    const request = fromBinary(ManageReceivedProviderShareNotesRequestSchema, bytes);
    if (request.change) assertFocusedTrustedIpcSender(event);
    return withLocalDesktopHostTransport(event, document, async (transport, signal) => {
      const response = await createClient(ProviderSharingService, transport).manageReceivedProviderShareNotes(request, { signal });
      return toBinary(ManageReceivedProviderShareNotesResponseSchema, response);
    });
  });
  ipcMain.handle("joko:product-feedback:manage", async (event, occurrence: unknown, serverId: unknown, bytes: unknown) => {
    const document = assertCurrentMainApplicationDocumentSender(event, occurrence);
    if (typeof serverId !== "string" || managedOrchestratorStatus.state !== "ready" || managedOrchestratorStatus.connection.serverId !== serverId
      || !(bytes instanceof Uint8Array) || bytes.byteLength > 256 * 1024) throw new Error("Local product feedback is unavailable.");
    const request = fromBinary(ManageProductFeedbackRequestSchema, bytes);
    request.windowId = `desktop-${event.sender.id}-${document}`;
    if (request.action === ProductFeedbackAction.SUBMIT) assertFocusedTrustedIpcSender(event);
    return withLocalDesktopHostTransport(event, document, async (transport, signal) => {
      const response = await createClient(HelpService, transport).manageProductFeedback(request, { signal });
      return toBinary(ManageProductFeedbackResponseSchema, response);
    });
  });
  ipcMain.handle("joko:device-ssh:identity", async (event, occurrence: unknown, bytes: unknown) => {
    const document = assertCurrentMainApplicationDocumentSender(event, occurrence);
    if (!(bytes instanceof Uint8Array) || bytes.byteLength > 4_096) throw new Error("Invalid SSH identity request.");
    assertFocusedTrustedIpcSender(event);
    return withLocalDesktopHostTransport(event, document, async (transport, signal) =>
      toBinary(PrepareDeviceSshIdentityResponseSchema, await createClient(DeviceSshService, transport).prepareDeviceSshIdentity(
        fromBinary(PrepareDeviceSshIdentityRequestSchema, bytes), { signal })));
  });
  ipcMain.handle("joko:device-ssh:access", async (event, occurrence: unknown, bytes: unknown) => {
    const document = assertCurrentMainApplicationDocumentSender(event, occurrence);
    if (bytes !== undefined && (!(bytes instanceof Uint8Array) || bytes.byteLength > 4_096)) throw new Error("Invalid SSH access request.");
    if (bytes !== undefined) assertFocusedTrustedIpcSender(event);
    return withLocalDesktopHostTransport(event, document, async (transport, signal) => {
      const client = createClient(DeviceSshService, transport);
      return bytes === undefined
        ? toBinary(ReadDeviceSshAccessResponseSchema, await client.readDeviceSshAccess({}, { signal }))
        : toBinary(ChangeDeviceSshAccessResponseSchema, await client.changeDeviceSshAccess(
          fromBinary(ChangeDeviceSshAccessRequestSchema, bytes), { signal }));
    });
  });
  ipcMain.handle("joko:device-terminal:settings", async (event, occurrence: unknown, bytes: unknown) => {
    const document = assertCurrentMainApplicationDocumentSender(event, occurrence);
    if (bytes !== undefined && (!(bytes instanceof Uint8Array) || bytes.byteLength > 1_024)) throw new Error("Invalid device terminal settings.");
    if (bytes !== undefined) assertFocusedTrustedIpcSender(event);
    return withLocalDesktopHostTransport(event, document, async (transport, signal) => {
      const client = createClient(DeviceTerminalService, transport);
      const state = bytes === undefined ? await client.getDeviceTerminalSettings({}, { signal })
        : await client.setDeviceTerminalSettings(fromBinary(SetDeviceTerminalSettingsRequestSchema, bytes), { signal });
      if (!state.settings) throw new Error("Missing device terminal settings.");
      return toBinary(DeviceTerminalSettingsSchema, state.settings);
    });
  });
  desktopRemoteDesktopViewers.register();
  ipcMain.handle("joko:input-handoff:bring-to-front", async (event, occurrence: unknown, ...args: unknown[]) => {
    const document = assertCurrentMainApplicationDocumentSender(event, occurrence);
    assertFocusedTrustedIpcSender(event);
    const [requestId, revision, digest] = args;
    if (args.length !== 3 || typeof requestId !== "string" || typeof revision !== "number" || typeof digest !== "string"
      || powerMonitor.getSystemIdleState(1) === "locked") return false;
    const raised = await desktopInputHandoffHost?.bringToFront(requestId, revision, digest);
    assertCurrentMainApplicationDocumentSender(event, document);
    return raised === true;
  });
  ipcMain.handle("joko:remote-desktop-consent:read", (event, occurrence: unknown) =>
    remoteDesktopConsentPrompt.read(assertCurrentMainApplicationDocumentSender(event, occurrence)));
  ipcMain.handle("joko:remote-desktop-consent:answer", (event, occurrence: unknown, requestId: unknown, approve: unknown) => {
    const document = assertCurrentMainApplicationDocumentSender(event, occurrence);
    if (typeof requestId !== "string" || typeof approve !== "boolean") throw new TypeError("Invalid Remote Desktop confirmation.");
    if (!mainWindow?.isFocused() || desktopRemoteDesktopHost?.state !== undefined || powerMonitor.getSystemIdleState(1) === "locked") return false;
    return remoteDesktopConsentPrompt.answer(document, requestId, approve);
  });
  ipcMain.on(DESKTOP_CHANNELS.preferredSystemLocaleGet, (event, ...parameters: unknown[]) => {
    let locale: DesktopSystemLocale | undefined;
    try {
      if (parameters.length === 0 && isTrustedDesktopIpcSender(event)) locale = preferredSystemLocale;
    } finally {
      // Preload waits for a synchronous reply even if the frame has not committed yet.
      event.returnValue = locale;
      if (externalPackagedE2e && event.sender === mainWindow?.webContents) {
        recordPackagedSmokeProgress(locale === undefined
          ? "main_window_preload_locale_denied" : "main_window_preload_locale_replied");
      }
    }
  });
  ipcMain.on(DESKTOP_CHANNELS.mainDocumentOccurrenceGet, (event, ...parameters: unknown[]) => {
    event.returnValue = parameters.length === 1 && isDesktopMainDocumentClaim(parameters[0])
      ? captureMainApplicationDocumentOccurrenceForSender(event, parameters[0])
      : undefined;
  });
  ipcMain.on(DESKTOP_CHANNELS.nativeGamepadCaptureDocument, (event, ...parameters: unknown[]) => {
    event.returnValue = (process.platform === "darwin" || process.platform === "win32" || process.platform === "linux")
      && parameters.length === 1
      && isDesktopMainDocumentClaim(parameters[0])
      ? captureNativeGamepadDocumentForSender(event, parameters[0])
      : undefined;
  });
  ipcMain.on(DESKTOP_CHANNELS.openWithCaptureDocument, (event, ...parameters: unknown[]) => {
    event.returnValue = process.platform === "win32" && parameters.length === 1
      && isDesktopMainDocumentClaim(parameters[0])
      ? captureDesktopOpenWithDocumentForSender(event, parameters[0])
      : undefined;
  });
  ipcMain.handle(DESKTOP_CHANNELS.deepLinkTakePending, (event, ...parameters: unknown[]) => {
    if (parameters.length !== 1) {
      throw new TypeError("Desktop deep-link pull requires its captured Document occurrence.");
    }
    const documentOccurrence = assertCurrentMainApplicationDocumentSender(event, parameters[0]);
    const claim = desktopDeepLinkDelivery.takeAfterRendererReady(documentOccurrence);
    if (claim !== undefined && packagedSmokeSecondInstanceAwaitingAcknowledgement
      && packagedSmokeSecondInstanceDelivery?.deliveryOccurrence === claim.deliveryOccurrence) {
      packagedSmokeSecondInstanceDelivery = Object.freeze({
        deliveryOccurrence: claim.deliveryOccurrence,
        documentOccurrence: claim.documentOccurrence
      });
      recordPackagedSmokeProgress("system_handoff_second_instance_delivery_ready");
    }
    return claim;
  });
  ipcMain.handle(DESKTOP_CHANNELS.taskSharingInvitationTake, (event, ...parameters: unknown[]) => {
    if (parameters.length !== 1) throw new TypeError("The invitation requires its captured Document.");
    const documentOccurrence = assertCurrentMainApplicationDocumentSender(event, parameters[0]);
    return desktopTaskSharingInvitations.take(documentOccurrence);
  });
  ipcMain.handle(DESKTOP_CHANNELS.taskSharingInvitationAcknowledge, (event, ...parameters: unknown[]) => {
    if (parameters.length !== 1) throw new TypeError("The invitation acknowledgement requires one exact object.");
    const value = parseDesktopDeepLinkAcknowledgement(parameters[0]);
    assertCurrentMainApplicationDocumentSender(event, value.documentOccurrence);
    return desktopTaskSharingInvitations.acknowledge(value.documentOccurrence, value.deliveryOccurrence);
  });
  ipcMain.handle(DESKTOP_CHANNELS.deepLinkAcknowledge, (event, ...parameters: unknown[]) => {
    if (parameters.length !== 1) throw new TypeError("Desktop deep-link acknowledgement requires one exact object.");
    const acknowledgement = parseDesktopDeepLinkAcknowledgement(parameters[0]);
    assertCurrentMainApplicationDocumentSender(event, acknowledgement.documentOccurrence);
    const accepted = desktopDeepLinkDelivery.acknowledge(acknowledgement);
    if (accepted && packagedSmokeSecondInstanceAwaitingAcknowledgement
      && packagedSmokeSecondInstanceDelivery?.documentOccurrence !== undefined
      && desktopDeepLinkDeliveryMatchesAcknowledgement(packagedSmokeSecondInstanceDelivery, acknowledgement)) {
      packagedSmokeSecondInstanceAwaitingAcknowledgement = false;
      packagedSmokeSecondInstanceDelivery = undefined;
      packagedSmokeSecondInstanceAcknowledged = true;
      recordPackagedSmokeProgress("system_handoff_second_instance_delivery_acknowledged");
    }
    return accepted;
  });
  ipcMain.handle(DESKTOP_CHANNELS.selectionContextMenuSetLocale, (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 1 || !isDesktopLocale(parameters[0])) {
      throw new TypeError("Selection context-menu locale must be en, zh-CN, or en-XA.");
    }
    const locale = parameters[0];
    const localeChanged = applicationMenuLocale !== locale;
    setSelectionContextMenuLocale(locale);
    applicationMenuLocale = locale;
    if (event.sender === mainWindow?.webContents && locale !== managedExtensionHostLocale) {
      managedExtensionHostLocale = locale;
      syncManagedExtensionHostLocale();
    }
    if (localeChanged) desktopRegionCapture?.refreshTranslationLocale();
    if (localeChanged) desktopRemoteDesktopViewers.refreshLocale();
    if (localeChanged) refreshDesktopRemoteDesktopLocalNotices();
    const overlayContents = getLiveWebContents(globalVoiceOverlayWindow);
    if (localeChanged && overlayContents !== null) {
      try {
        overlayContents.send(DESKTOP_CHANNELS.globalVoiceOverlayLocaleChanged, applicationMenuLocale);
      } catch {
        // Locale is still committed for native surfaces; a retiring overlay cannot observe it.
      }
    }
    if (runtimeProcessMonitorWindow !== undefined && !runtimeProcessMonitorWindow.isDestroyed()) {
      runtimeProcessMonitorWindow.setTitle(runtimeProcessMonitorWindowTitle());
    }
    installDesktopApplicationMenu();
    refreshTrayContextMenu();
  });
  ipcMain.handle(DESKTOP_CHANNELS.applicationMenuConfigure, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 1) throw new TypeError("Application-menu configuration requires one patch object.");
    const patch = parseMacApplicationMenuConfigurationPatch(parameters[0]);
    const recordingTransition = patch.shortcutRecording === undefined
      ? undefined
      : applicationMenuShortcutRecordingLeases.set(event.sender.id, patch.shortcutRecording);
    const renderer = event.sender === mainWindow?.webContents ? "primary" : "auxiliary";
    const result = applicationMenuConfigurationState.apply(recordingTransition === undefined
      ? patch
      : { ...patch, shortcutRecording: recordingTransition.active }, renderer);
    if (result.menuChanged) installDesktopApplicationMenu();
    if (recordingTransition !== undefined) configureRegionCaptureShortcut();
    for (const command of result.commands) dispatchApplicationMenuCommand(command);
    if (recordingTransition !== undefined && !recordingTransition.wasActive && recordingTransition.active) {
      await suspendShortcutsForRecording(GLOBAL_VOICE_APPLICATION_SHORTCUT_RECORDING_SUSPENSION);
    } else if (recordingTransition !== undefined && recordingTransition.wasActive && !recordingTransition.active) {
      await restoreShortcutsAfterRecording(GLOBAL_VOICE_APPLICATION_SHORTCUT_RECORDING_SUSPENSION);
      void globalVoiceShortcutRecovery.request();
    }
  });
  ipcMain.handle(DESKTOP_CHANNELS.appGetInfo, (event, ...parameters: unknown[]) => {
    assertTrustedWindowMetadataSender(event);
    if (parameters.length !== 0) throw new TypeError("Desktop app info does not accept parameters.");
    return {
      name: app.getName(),
      version: app.getVersion(),
      defaultDeviceName: hostname().trim() || "Unknown Device",
      platform: process.platform,
      electronVersion: process.versions.electron,
      persistentCredentialStorage: secureStorageAvailable()
    };
  });
  ipcMain.handle(DESKTOP_CHANNELS.sessionWindowOpen, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 1 || !isDesktopSessionWindowOpenRequest(parameters[0])) {
      throw new TypeError("Task window open requires one bounded owner identity.");
    }
    const request = parameters[0];
    const requestedOwner: DesktopSessionWindowOwner = {
      profileId: request.profileId,
      sessionId: request.sessionId
    };
    const senderOwner = sessionWindows.ownerForContents(event.sender);
    const partnerOwner = partnerWindows.get(event.sender)?.owner;
    if (!sessionWindowOwnerMayRequest(senderOwner, requestedOwner)
      || (partnerOwner !== undefined && partnerOwner.profileId !== requestedOwner.profileId)) {
      throw new Error("Task windows cannot cross their bound profile.");
    }
    const source = trustedApplicationWindowForContents(event.sender);
    if (source === undefined) throw new Error("Task window open requires its exact application window.");
    return openSessionApplicationWindow(request, source);
  });
  ipcMain.handle(DESKTOP_CHANNELS.sessionWindowGetOwner, (event, ...parameters: unknown[]) => {
    assertTrustedWindowMetadataSender(event);
    if (parameters.length !== 0) throw new TypeError("Task window owner does not accept parameters.");
    const context = sessionWindows.contextForContents(event.sender);
    if (context === undefined || ownedSessionWindowForContents(event.sender) === undefined) {
      throw new Error("Task window owner is unavailable outside its exact application window.");
    }
    return context;
  });
  ipcMain.handle(DESKTOP_CHANNELS.partnerWindowOpen, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 1 || !isDesktopPartnerWindowOwner(parameters[0])) {
      throw new TypeError("Partner window open requires one bounded conversation identity.");
    }
    const source = trustedApplicationWindowForContents(event.sender);
    const owner = parameters[0];
    if (source === undefined || source === runtimeProcessMonitorWindow
      || !partnerWindowOwnerMayRequest(sessionWindows.ownerForContents(event.sender), partnerWindows.get(event.sender)?.owner, owner)) {
      throw new Error("Partner window open requires an application window on its bound node.");
    }
    return openConversationApplicationWindow({ partnerWindow: owner }, source);
  });
  ipcMain.handle(DESKTOP_CHANNELS.partnerWindowGetOwner, (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    const binding = partnerWindows.get(event.sender);
    if (parameters.length !== 0 || binding === undefined) throw new Error("Partner window owner requires its exact application window.");
    return binding.owner;
  });
  ipcMain.handle(DESKTOP_CHANNELS.extensionWindowOpen, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 1 || !isDesktopExtensionWindowOwner(parameters[0])) {
      throw new TypeError("Extension window open requires one exact node and Extension owner.");
    }
    return openExtensionApplicationWindow(parameters[0]);
  });
  ipcMain.handle(DESKTOP_CHANNELS.extensionLibraryPickLocation, async (event, ...parameters: unknown[]) => {
    const owner = assertFocusedTrustedIpcSender(event);
    if (parameters.length !== 0) throw new TypeError("Extension Library location selection does not accept parameters.");
    const selection = await dialog.showOpenDialog(owner, {
      title: "Choose an Extension Library location",
      properties: ["openDirectory"]
    });
    const selected = selection.canceled ? undefined : selection.filePaths[0];
    return selected === undefined
      ? { cancelled: true as const }
      : { cancelled: false as const, path: resolve(selected) };
  });
  ipcMain.handle(DESKTOP_CHANNELS.projectPickDirectory, async (event, ...parameters: unknown[]) => {
    const owner = assertFocusedTrustedIpcSender(event);
    if (parameters.length !== 1 || !isDesktopProjectDirectoryRequest(parameters[0])) {
      throw new TypeError("Project directory selection requires one managed service identity.");
    }
    const request = parameters[0];
    const ownsWindow = (): boolean => event.sender === mainWindow?.webContents
      || sessionWindows.ownerForContents(event.sender)?.profileId === request.profileId;
    const ownsService = (): boolean => projectDirectoryAuthorityMatches(
      request, managedOrchestratorStatus, managedOrchestratorRuntime?.connection,
      managedOrchestratorConnection, managedOrchestratorExitFence.shutdownStarted
    );
    if (!ownsWindow() || !ownsService()) throw new Error("Project directory selection requires the current local service.");
    const selection = await dialog.showOpenDialog(owner, {
      title: "Choose a project directory",
      properties: ["openDirectory"]
    });
    assertTrustedIpcSender(event);
    if (owner.isDestroyed() || !ownsWindow() || !ownsService()) throw new Error("Project directory selection expired.");
    const selected = selection.canceled ? undefined : selection.filePaths[0];
    return selected === undefined
      ? { cancelled: true as const }
      : { cancelled: false as const, path: resolve(selected) };
  });
  ipcMain.handle(DESKTOP_CHANNELS.extensionLibraryReveal, async (event, ...parameters: unknown[]) => {
    assertFocusedTrustedIpcSender(event);
    if (parameters.length !== 1) throw new TypeError("Extension Library reveal requires one request.");
    const request = parseExtensionLibraryRevealRequest(parameters[0]);
    extensionLibraryGestures.attempt(request.extensionId, "reveal");
    const file = await resolveVerifiedExtensionLibraryFile(request.root, request.path);
    assertFocusedTrustedIpcSender(event);
    shell.showItemInFolder(file.absolutePath);
    return true;
  });
  ipcMain.handle(DESKTOP_CHANNELS.extensionLibraryBeginSave, async (event, ...parameters: unknown[]) => {
    const owner = assertFocusedTrustedIpcSender(event);
    if (parameters.length !== 1) throw new TypeError("Extension Library save requires one request.");
    const request = parseExtensionLibraryBeginSaveRequest(parameters[0]);
    extensionLibraryGestures.attempt(request.extensionId, "saveAs");
    extensionLibraryGestures.beginSaveDialog();
    let selection: Awaited<ReturnType<typeof dialog.showSaveDialog>>;
    try {
      selection = await dialog.showSaveDialog(owner, {
        title: "Save an Extension Library file",
        defaultPath: request.name,
        ...(desktopFileExtension(request.name) === undefined
          ? {}
          : { filters: [{ name: "Extension Library file", extensions: [desktopFileExtension(request.name)!] }] })
      });
    } finally {
      extensionLibraryGestures.endSaveDialog();
    }
    if (selection.canceled || selection.filePath === undefined) return { cancelled: true as const };
    assertTrustedIpcSender(event);
    const destination = await captureUserSelectedFile(resolve(selection.filePath));
    assertTrustedIpcSender(event);
    trackExtensionLibraryGestureScope(event.sender);
    return {
      cancelled: false as const,
      ticketId: extensionLibraryGestures.issueSaveTicket(event.sender, request.extensionId, destination)
    };
  });
  ipcMain.on(DESKTOP_CHANNELS.extensionLibraryCommitSave, (event, ...parameters: unknown[]) => {
    const [port] = event.ports;
    if (port === undefined || event.ports.length !== 1) {
      for (const extra of event.ports) extra.close();
      return;
    }
    let open = true;
    port.once("close", () => { open = false; });
    const assertCurrent = () => {
      if (!open) throw new Error("Extension Library save bridge was closed.");
      assertTrustedIpcSender(event);
    };
    void (async () => {
      assertCurrent();
      const owner = BrowserWindow.fromWebContents(event.sender) ?? undefined;
      if (parameters.length !== 1) throw new TypeError("Extension Library save commit requires one request.");
      const request = parseExtensionLibraryCommitSaveRequest(parameters[0]);
      const destination = extensionLibraryGestures.takeSaveTicket(event.sender, request.extensionId, request.ticketId);
      port.start();
      const receipt = await saveExtensionLibraryFile(request, destination, extensionLibrarySavePortSource(port), assertCurrent);
      reportNativeSaveFinalization(owner, receipt);
      if (open) port.postMessage({ bytes: receipt.bytes });
    })().catch(() => {
      if (open) port.postMessage("failed");
    }).finally(() => port.close()).catch(() => undefined);
  });
  ipcMain.handle(DESKTOP_CHANNELS.extensionLibraryCancelSave, (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 1 || typeof parameters[0] !== "string") {
      throw new TypeError("Extension Library save cancellation requires one ticket identity.");
    }
    extensionLibraryGestures.cancelSaveTicket(event.sender, parameters[0]);
  });
  ipcMain.handle(DESKTOP_CHANNELS.extensionLibraryClipboardWrite, (event, ...parameters: unknown[]) => {
    assertFocusedTrustedIpcSender(event);
    if (parameters.length !== 1) throw new TypeError("Extension Library clipboard write requires one request.");
    const request = parseExtensionLibraryClipboardRequest(parameters[0]);
    try {
      extensionLibraryGestures.attempt(request.extensionId, "clipboardWrite");
    } catch (error) {
      if (error instanceof ExtensionLibraryGestureError && error.code === "RATE_LIMITED") return error.code;
      throw error;
    }
    const image = nativeImage.createFromBuffer(Buffer.from(request.bytes));
    if (image.isEmpty()) throw new TypeError("Extension Library clipboard PNG could not be decoded.");
    assertFocusedTrustedIpcSender(event);
    clipboard.writeImage(image);
    return request.bytes.byteLength;
  });
  ipcMain.handle(DESKTOP_CHANNELS.sessionDragPreviewBegin, (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 1 || !isDesktopSessionDragPreviewRequest(parameters[0])) {
      throw new TypeError("Task drag preview requires one exact bounded request.");
    }
    const source = trustedApplicationWindowForContents(event.sender);
    if (source === undefined || source === runtimeProcessMonitorWindow) {
      throw new Error("Task drag preview requires a primary task application window.");
    }
    const request = parameters[0];
    const senderOwner = sessionWindows.ownerForContents(event.sender);
    const partnerOwner = partnerWindows.get(event.sender)?.owner;
    if ("partnerWindow" in request) {
      if (!partnerWindowOwnerMayRequest(senderOwner, partnerOwner, request.partnerWindow)) {
        throw new Error("Conversation drag preview cannot cross its bound profile.");
      }
    } else if (
      !sessionWindowOwnerMayRequest(senderOwner, { profileId: request.profileId, sessionId: request.sessionId })
      || (partnerOwner !== undefined && request.profileId !== partnerOwner.profileId)
    ) {
      throw new Error("Conversation drag preview cannot cross its bound profile.");
    }
    const preview = createNativeSessionDragPreview(source, request);
    const started = sessionDragPreviewCoordinator.begin(source, request, preview);
    if (!started) preview.destroy();
    if (started && process.platform === "darwin") {
      void globalVoiceNativeShortcut.armSessionDragRelease().catch(() => undefined);
    }
    return started;
  });
  ipcMain.handle(DESKTOP_CHANNELS.sessionDragPreviewEnd, (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 1 || !isDesktopSessionDragGestureId(parameters[0])) {
      throw new TypeError("Task drag preview end requires one bounded gesture identity.");
    }
    const source = trustedApplicationWindowForContents(event.sender);
    if (source === undefined || source === runtimeProcessMonitorWindow) {
      throw new Error("Task drag preview end requires its primary task application window.");
    }
    return sessionDragPreviewCoordinator.end(source, parameters[0]);
  });
  ipcMain.handle(DESKTOP_CHANNELS.sessionWindowOpenIfDroppedOutside, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 1 || !isDesktopSessionDragGestureId(parameters[0])) {
      throw new TypeError("Task window drop requires one bounded gesture identity.");
    }
    const source = trustedApplicationWindowForContents(event.sender);
    if (source === undefined || source === runtimeProcessMonitorWindow) {
      throw new Error("Task window drop requires its primary task application window.");
    }
    const nativeResult = await sessionDragNativeResultFence.consume(source, parameters[0]);
    if (nativeResult !== undefined) {
      return nativeResult;
    }
    const completion = sessionDragPreviewCoordinator.finish(source, parameters[0]);
    if (completion === undefined || completion.kind === "inside") return { opened: false } as const;
    return openDroppedConversation(completion, source, completion.point);
  });
  ipcMain.handle(DESKTOP_CHANNELS.runtimeProcessMonitorOpen, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 1) throw new TypeError("Runtime process monitor open requires one exact owner.");
    const monitorOwner = parseDesktopRuntimeProcessMonitorOwner(parameters[0]);
    const owner = trustedApplicationWindowForContents(event.sender);
    const sessionOwner = sessionWindows.ownerForContents(event.sender);
    const allowedOwner = owner === mainWindow || (owner !== undefined && ownedSessionWindowForContents(event.sender) === owner);
    if (!allowedOwner || owner === undefined || owner === runtimeProcessMonitorWindow ||
      (sessionOwner !== undefined && sessionOwner.profileId !== monitorOwner.profileId)) {
      throw new Error("Runtime process monitor can only be opened by a primary application window.");
    }
    return openRuntimeProcessMonitorWindow(owner, monitorOwner);
  });
  ipcMain.handle(DESKTOP_CHANNELS.runtimeProcessMonitorSampleDesktop, async (event, ...parameters: unknown[]) => {
    if (parameters.length !== 0) throw new TypeError("Desktop runtime process sampling does not accept parameters.");
    const source = assertTrustedWindowControlSender(event);
    if (source.isDestroyed() || !source.isVisible() || source.isMinimized()) {
      throw new Error("Desktop runtime process sampling is inactive while its window is hidden.");
    }
    return parseDesktopRuntimeProcessSample(desktopRuntimeProcessSampler.sample());
  });
  ipcMain.handle(DESKTOP_CHANNELS.runtimeProcessDiagnosticsGetOwner, async (event, ...parameters: unknown[]) => {
    assertRuntimeProcessDiagnosticsSender(event);
    if (parameters.length !== 0) throw new TypeError("Runtime diagnostics owner lookup does not accept parameters.");
    return runtimeProcessMonitorBroker.ownerForMonitor(event.sender);
  });
  ipcMain.handle(DESKTOP_CHANNELS.runtimeProcessDiagnosticsRequest, async (event, ...parameters: unknown[]) => {
    assertRuntimeProcessDiagnosticsSender(event);
    if (parameters.length !== 1) throw new TypeError("Runtime diagnostics requires one exact request.");
    const monitorWindow = runtimeProcessMonitorWindowForEvent(event);
    if (monitorWindow === undefined || !monitorWindow.isVisible() || monitorWindow.isMinimized()) {
      throw new Error("Runtime diagnostics sampling is inactive while its window is hidden.");
    }
    const request = parseDesktopRuntimeProcessMonitorRequest(parameters[0]);
    const ownerContents = runtimeProcessMonitorBroker.acceptRequest(event.sender, request);
    if (ownerContents.isDestroyed() || trustedApplicationWindowForContents(ownerContents) === undefined) {
      runtimeProcessMonitorBroker.clearMonitorDocument(event.sender);
      throw new Error("Runtime diagnostics owner is no longer available.");
    }
    try {
      ownerContents.send(DESKTOP_CHANNELS.runtimeProcessMonitorRequest, request);
    } catch (error: unknown) {
      runtimeProcessMonitorBroker.cancelRequest(event.sender, request.requestId);
      throw error;
    }
  });
  ipcMain.handle(DESKTOP_CHANNELS.runtimeProcessMonitorRespond, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 1) throw new TypeError("Runtime process monitor requires one exact response.");
    const response = parseDesktopRuntimeProcessMonitorResponse(parameters[0]);
    const monitorContents = runtimeProcessMonitorBroker.acceptResponse(event.sender, response);
    if (monitorContents.isDestroyed() || runtimeProcessMonitorWindow?.webContents !== monitorContents ||
      !isRuntimeProcessMonitorNavigation(monitorContents.getURL())) {
      throw new Error("Runtime diagnostics window is no longer available.");
    }
    monitorContents.send(DESKTOP_CHANNELS.runtimeProcessDiagnosticsResponse, response);
  });
  ipcMain.on(DESKTOP_CHANNELS.runtimeProcessDiagnosticsRetiredAcknowledge, (event, ...parameters: unknown[]) => {
    if (parameters.length !== 1) return;
    let retirement: ReturnType<typeof parseDesktopRuntimeProcessMonitorRetirement>;
    try { retirement = parseDesktopRuntimeProcessMonitorRetirement(parameters[0]); } catch { return; }
    if (event.senderFrame !== event.sender.mainFrame || event.sender.isDestroyed() ||
      !isRuntimeProcessMonitorNavigation(event.sender.getURL())) {
      return;
    }
    const contents = event.sender;
    setImmediate(() => {
      runtimeProcessMonitorRetirementAcknowledgements.acknowledge(
        contents,
        retirement.retirementOccurrence
      );
    });
  });
  ipcMain.handle(DESKTOP_CHANNELS.runtimeProcessMonitorRetire, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 1) throw new TypeError("Runtime process monitor retirement requires one exact owner.");
    const owner = parseDesktopRuntimeProcessMonitorOwner(parameters[0]);
    const binding = runtimeProcessMonitorBroker.binding;
    if (binding === undefined) return;
    if (binding.ownerEndpoint !== event.sender || !sameDesktopRuntimeProcessMonitorOwner(binding.owner, owner)) {
      throw new Error("Runtime process monitor retirement crossed its owner occurrence.");
    }
    destroyRuntimeProcessMonitorWindow(false);
  });
  ipcMain.handle(DESKTOP_CHANNELS.layoutInspectorWidth, (event, ...parameters: unknown[]) => {
    if (parameters.length !== 2 && parameters.length !== 3) throw new TypeError("Inspector layout requires a document and width.");
    assertCurrentMainApplicationDocumentSender(event, parameters[0]);
    if (mainWindow !== undefined && !quitting) inspectorGeometry.get(mainWindow)?.setWidth(parameters[1], parameters[2]);
  });
  ipcMain.handle(DESKTOP_CHANNELS.layoutReset, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 0) throw new TypeError("Layout reset does not accept parameters.");
    await resetDesktopApplicationLayout(event.sender);
  });
  ipcMain.handle(DESKTOP_CHANNELS.windowInteractionGet, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 0) throw new TypeError("Window-interaction get does not accept parameters.");
    const store = requireDesktopWindowInteractionSettings();
    await store.initialize();
    return store.get();
  });
  ipcMain.handle(DESKTOP_CHANNELS.mainWindowCloseSettingsGet, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 0) throw new TypeError("Main-window close settings get does not accept parameters.");
    const store = requireDesktopMainWindowCloseSettings();
    await store.initialize();
    return store.get();
  });
  ipcMain.handle(DESKTOP_CHANNELS.mainWindowCloseSettingsSet, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 1) throw new TypeError("Main-window close settings set requires one request.");
    const change = parseMainWindowCloseSettingsChange(parameters[0], process.platform);
    const settings = await requireDesktopMainWindowCloseSettings().set(change,
      () => !event.sender.isDestroyed() && canApplyMainWindowClose());
    mainWindowCloseController?.cancelPending();
    broadcastDesktopMainWindowCloseSettings(settings);
    return settings;
  });
  registerDesktopWallpaperIpc({
    ipc: ipcMain,
    store: requireDesktopWallpaperStore,
    captureOwner: captureDesktopWallpaperOwner,
    assertDockOwner: event => {
      if (event.sender !== mainWindow?.webContents && !sessionWindows.hasContents(event.sender)) {
        throw new Error("Dock icons require a main or task window.");
      }
    },
    pickPlaylistFiles: async event => {
      const owner = trustedApplicationWindowForContents(event.sender);
      if (owner === undefined) throw new Error("Wallpaper import requires its current application window.");
      const selected = await dialog.showOpenDialog(owner, {
        properties: ["openFile", "multiSelections"], filters: [{ name: "PNG / JPEG / WebP / MP4", extensions: ["png", "jpg", "jpeg", "webp", "mp4"] }]
      });
      return selected.canceled ? [] : selected.filePaths;
    },
    pickFile: async event => {
      const owner = trustedApplicationWindowForContents(event.sender);
      if (owner === undefined) throw new Error("Wallpaper import requires its current application window.");
      const selected = await dialog.showOpenDialog(owner, {
        properties: ["openFile"], filters: [{ name: "PNG / JPEG / WebP / MP4", extensions: ["png", "jpg", "jpeg", "webp", "mp4"] }]
      });
      return selected.canceled || selected.filePaths.length !== 1 ? undefined : selected.filePaths[0];
    }
  });
  ipcMain.handle(DESKTOP_CHANNELS.windowInteractionSet, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 1 || typeof parameters[0] !== "boolean") {
      throw new TypeError("Window-interaction set requires one boolean.");
    }
    const settings = await requireDesktopWindowInteractionSettings()
      .setSwallowActivationClick(parameters[0]);
    broadcastDesktopWindowInteractionSettings([
      ...applicationWindows(),
      ...liveInspectorWindows()
    ], DESKTOP_CHANNELS.windowInteractionChanged, settings);
    return settings;
  });
  ipcMain.handle(DESKTOP_CHANNELS.pageSearchStart, (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 1) throw new TypeError("Desktop page search requires one request.");
    const request = parseDesktopPageSearchRequest(parameters[0]);
    const requestTokens = bindDesktopPageSearchResults(event.sender);
    const requestId = event.sender.findInPage(request.text, {
      forward: request.forward,
      findNext: request.findNext
    });
    requestTokens.set(requestId, request.requestToken);
    return requestId;
  });
  ipcMain.handle(DESKTOP_CHANNELS.pageSearchStop, (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 1) throw new TypeError("Desktop page search stop requires one action.");
    const action = parseDesktopPageSearchStopAction(parameters[0]);
    pageSearchTokensByContents.get(event.sender)?.clear();
    event.sender.stopFindInPage(action);
  });
  ipcMain.handle(DESKTOP_CHANNELS.windowPluginVisibility, (event, ...args: unknown[]) => {
    assertTrustedIpcSender(event);
    const window = assertTrustedWindowControlSender(event);
    if (args.length !== 1) throw new TypeError("Invalid plugin visibility request.");
    const frame = event.senderFrame;
    return applyPluginWindowVisibility(window, args[0], process.platform, () => window === mainWindow
      ? ensureTrayAvailable() : Promise.resolve(ownedSessionWindowForContents(event.sender) === window),
    () => !window.isDestroyed() && event.sender.mainFrame === frame && isTrustedDesktopIpcSender(event)
      && trustedApplicationWindowForContents(event.sender) === window);
  });
  ipcMain.handle(DESKTOP_CHANNELS.windowMinimize, (event) => {
    assertTrustedWindowControlSender(event).minimize();
  });
  ipcMain.handle(DESKTOP_CHANNELS.windowToggleMaximize, (event) => {
    const window = assertTrustedWindowControlSender(event);
    if (window.isMaximized()) {
      if (window === mainWindow) noteMainWindowRestore?.();
      window.unmaximize();
    } else window.maximize();
    return window.isMaximized();
  });
  ipcMain.handle(DESKTOP_CHANNELS.windowToggleFullscreen, (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 0) throw new TypeError("Desktop fullscreen does not accept parameters.");
    const sessionWindow = ownedSessionWindowForContents(event.sender);
    return toggleApplicationWindowFullscreen(event.sender, BrowserWindow.fromWebContents(event.sender), mainWindow, sessionWindow);
  });
  ipcMain.handle(DESKTOP_CHANNELS.windowClose, async (event, ...parameters: unknown[]) => {
    const window = assertTrustedWindowControlSender(event);
    if (parameters.length !== 0) throw new TypeError("Desktop close does not accept parameters.");
    if (window === mainWindow) {
      window.close();
      return;
    }
    if (window === runtimeProcessMonitorWindow) {
      recordPackagedSmokeProgress("runtime_process_monitor_close_ipc_received");
      hideRuntimeProcessMonitorWindow(window, true);
      return;
    }
    if (ownedSessionWindowForContents(event.sender) === window || partnerWindows.get(event.sender)?.window === window) {
      window.close();
      return;
    }
    const extensionOwner = extensionWindowIdsByContents.get(event.sender);
    if (extensionOwner !== undefined && extensionWindows.get(desktopExtensionWindowKey(extensionOwner)) === window) {
      window.close();
      return;
    }
    throw new Error("Desktop close requests are restricted to application windows.");
  });
  ipcMain.handle(DESKTOP_CHANNELS.inspectorWindowActivate, (event, ...parameters: unknown[]) => {
    if (parameters.length > 1 || parameters.length === 1 && (typeof parameters[0] !== "string" || !/^[0-9a-f-]{36}$/u.test(parameters[0]))) throw new TypeError("Inspector activation requires an optional exact occurrence.");
    assertTrustedIpcSender(event);
    const owner = BrowserWindow.fromWebContents(event.sender);
    if (owner === null || owner !== mainWindow || event.sender !== owner.webContents) {
      throw new Error("Inspector activation did not originate from the trusted primary application window.");
    }
    const entry = parameters.length === 0 ? inspectorWindows.values().next().value as InspectorWindowEntry | undefined
      : [...inspectorWindows.values()].find(candidate => candidate.occurrence === parameters[0]);
    if (entry === undefined || entry.window.isDestroyed() || entry.owner !== owner ||
      !entry.lifecycle.owns(owner, entry.window) || BrowserWindow.getFocusedWindow() !== owner) return false;
    return entry.lifecycle.activate(owner, entry.window);
  });
  ipcMain.handle(DESKTOP_CHANNELS.inspectorWindowIdentity, (event, ...parameters: unknown[]) => {
    if (parameters.length !== 0) throw new TypeError("Inspector identity does not accept parameters.");
    const child = assertTrustedInspectorWindowSender(event);
    const occurrence = inspectorWindows.get(child)?.occurrence;
    if (occurrence === undefined) {
      throw new Error("Inspector identity is unavailable for a retired occurrence.");
    }
    return occurrence;
  });
  ipcMain.handle(DESKTOP_CHANNELS.inspectorWindowReady, (event, ...parameters: unknown[]) => {
    if (parameters.length !== 0) throw new TypeError("Inspector readiness does not accept parameters.");
    const window = assertTrustedInspectorWindowSender(event);
    const lifecycle = inspectorWindows.get(window)?.lifecycle;
    if (lifecycle === undefined || !lifecycle.markReady(window)) {
      throw new Error("Inspector readiness did not originate from the current detached Inspector.");
    }
    if (lifecycle.canReveal(window)) {
      window.show();
      window.focus();
    }
  });
  ipcMain.handle(DESKTOP_CHANNELS.inspectorWindowMinimize, (event, ...parameters: unknown[]) => {
    if (parameters.length !== 0) throw new TypeError("Inspector minimize does not accept parameters.");
    assertTrustedInspectorWindowSender(event).minimize();
  });
  ipcMain.handle(DESKTOP_CHANNELS.inspectorWindowToggleMaximize, (event, ...parameters: unknown[]) => {
    if (parameters.length !== 0) throw new TypeError("Inspector maximize does not accept parameters.");
    const window = assertTrustedInspectorWindowSender(event);
    if (window.isMaximized()) window.unmaximize(); else window.maximize();
    return window.isMaximized();
  });
  ipcMain.handle(DESKTOP_CHANNELS.windowMirrorTheme, async (event, theme: unknown) => {
    const observation = externalPackagedE2e && isDesktopWindowTheme(theme) ? `window_theme_mirror_${theme}` : undefined;
    if (observation) recordPackagedSmokeProgress(`${observation}_requested`);
    const assertOwner = (): void => {
      assertTrustedIpcSender(event);
      if (quitting || event.sender !== mainWindow?.webContents && !sessionWindows.hasContents(event.sender)) {
        throw new Error("Window appearance requires a current application window.");
      }
    };
    const appearance = desktopWindowAppearance;
    try {
      assertOwner();
      if (!appearance || !isDesktopWindowTheme(theme)) throw new TypeError("Invalid Desktop window appearance.");
      await appearance.save(theme, assertOwner);
      refreshDesktopDockIcon();
      if (observation) recordPackagedSmokeProgress(`${observation}_saved`);
    } catch (error) {
      if (observation) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        const outcome = typeof code === "string" && /^[A-Z][A-Z0-9_]{1,23}$/u.test(code) ? code : "rejected";
        recordPackagedSmokeProgress(`${observation}_failed_${outcome}`);
      }
      throw error;
    }
    const color = desktopWindowBackground(appearance.theme(), nativeTheme.shouldUseDarkColors);
    for (const window of [mainWindow, ...sessionWindows.values()]) {
      if (window && !window.isDestroyed()) window.setBackgroundColor(color);
    }
  });
  ipcMain.handle(DESKTOP_CHANNELS.windowSetZoomFactor, (event, ...parameters: unknown[]) => {
    assertTrustedWindowControlSender(event);
    if (parameters.length !== 1 || typeof parameters[0] !== "number" || !Number.isFinite(parameters[0])) {
      throw new TypeError("Desktop zoom factor must be one finite number.");
    }
    const zoomFactor = parameters[0];
    if (zoomFactor < 0.5 || zoomFactor > 3 || Math.abs(zoomFactor * 10 - Math.round(zoomFactor * 10)) > Number.EPSILON * 10) {
      throw new RangeError("Desktop zoom factor must be from 0.5 through 3 in 0.1 increments.");
    }
    currentWindowZoomFactor = zoomFactor;
    for (const applicationWindow of applicationWindows()) {
      try { getLiveWebContents(applicationWindow)?.setZoomFactor(zoomFactor); } catch {}
    }
    for (const child of liveInspectorWindows()) {
      try { getLiveWebContents(child)?.setZoomFactor(zoomFactor); } catch {}
    }
  });
  ipcMain.handle(DESKTOP_CHANNELS.inspectorWindowClose, (event, ...parameters: unknown[]) => {
    if (parameters.length !== 1 || (parameters[0] !== "user" && parameters[0] !== "passive")) {
      throw new TypeError("Inspector close requires one current-v1 close kind.");
    }
    const window = assertTrustedInspectorWindowSender(event);
    const entry = inspectorWindows.get(window);
    const lifecycle = entry?.lifecycle;
    if (lifecycle === undefined || (parameters[0] === "user"
      ? !lifecycle.markUserClosing(window)
      : !lifecycle.markPassiveClosing(window))) {
      throw new Error("Inspector close did not originate from the current detached Inspector.");
    }
    entry!.closing = true;
    window.close();
  });
  ipcMain.handle(DESKTOP_CHANNELS.traySetIcon, (event, ...parameters: unknown[]) => {
    if (parameters.length !== 2) {
      throw new TypeError("Desktop tray icon requires one captured occurrence and data URL.");
    }
    assertCurrentMainApplicationDocumentSender(event, parameters[0]);
    ensureTray(trayIconFromDataUrl(parameters[1]));
  });
  ipcMain.handle(DESKTOP_CHANNELS.notify, (event, ...parameters: unknown[]) => {
    if (parameters.length !== 2) {
      throw new TypeError("Desktop notification requires one captured occurrence and notification object.");
    }
    const documentOccurrence = assertCurrentMainApplicationDocumentSender(event, parameters[0]);
    desktopNotifications.show(event.sender, documentOccurrence, parseDesktopNotification(parameters[1]));
  });
  ipcMain.handle(DESKTOP_CHANNELS.attentionMark, (event, ...parameters: unknown[]) => {
    if (parameters.length !== 2) {
      throw new TypeError("Desktop attention mark requires one captured occurrence and exact key.");
    }
    assertCurrentMainApplicationDocumentSender(event, parameters[0]);
    requireDesktopAttentionBadgeController().mark(event.sender.id, parseDesktopAttentionKey(parameters[1]));
  });
  ipcMain.handle(DESKTOP_CHANNELS.attentionClear, (event, ...parameters: unknown[]) => {
    if (parameters.length !== 2) {
      throw new TypeError("Desktop attention clear requires one captured occurrence and exact key.");
    }
    assertCurrentMainApplicationDocumentSender(event, parameters[0]);
    requireDesktopAttentionBadgeController().clear(event.sender.id, parseDesktopAttentionKey(parameters[1]));
  });
  ipcMain.handle(DESKTOP_CHANNELS.nativeGamepadGetSnapshot, (event, ...parameters: unknown[]) => {
    if (parameters.length !== 1) {
      throw new TypeError("Native gamepad snapshot requires its captured Document occurrence.");
    }
    assertNativeGamepadSender(event, parameters[0]);
    return requireNativeGamepadRuntime().snapshot();
  });
  ipcMain.handle(DESKTOP_CHANNELS.nativeGamepadSetClientState, (event, ...parameters: unknown[]) => {
    if (parameters.length !== 2) {
      throw new TypeError("Native gamepad client state requires its captured Document occurrence and one request.");
    }
    const owner = assertNativeGamepadSender(event, parameters[0]);
    return requireNativeGamepadRuntime().setClientState(
      owner,
      parseDesktopNativeGamepadClientState(parameters[1])
    );
  });
  ipcMain.handle(DESKTOP_CHANNELS.nativeGamepadProbe, (event, ...parameters: unknown[]) => {
    if (parameters.length !== 1) {
      throw new TypeError("Native gamepad probe requires its captured Document occurrence.");
    }
    assertNativeGamepadSender(event, parameters[0]);
    return requireNativeGamepadRuntime().probe();
  });
  ipcMain.handle(DESKTOP_CHANNELS.dedicatedHardwareGetState, (event, ...parameters: unknown[]) => {
    assertDedicatedHardwareSender(event);
    if (parameters.length !== 0) throw new TypeError("Dedicated hardware state does not accept parameters.");
    const controller = requireDedicatedHardwareController();
    controller.poll();
    return controller.snapshot();
  });
  ipcMain.handle(DESKTOP_CHANNELS.dedicatedHardwareSetSettings, async (event, ...parameters: unknown[]) => {
    assertDedicatedHardwareSender(event, { focused: true });
    if (parameters.length !== 1) throw new TypeError("Dedicated hardware settings require one request.");
    const request = parseDedicatedHardwareSettingsRequest(parameters[0]);
    dedicatedHardwareTaskFocusFence.clear();
    return requireDedicatedHardwareController().setSettings(request.model, request.settings);
  });
  ipcMain.handle(DESKTOP_CHANNELS.dedicatedHardwareResetSettings, async (event, ...parameters: unknown[]) => {
    assertDedicatedHardwareSender(event, { focused: true });
    if (parameters.length !== 1) throw new TypeError("Dedicated hardware reset requires one request.");
    const request = parseDedicatedHardwareResetRequest(parameters[0]);
    dedicatedHardwareTaskFocusFence.clear();
    return requireDedicatedHardwareController().resetSettings(request.model, request.scope);
  });
  ipcMain.handle(DESKTOP_CHANNELS.dedicatedHardwareProbe, (event, ...parameters: unknown[]) => {
    assertDedicatedHardwareSender(event, { focused: true });
    if (parameters.length !== 1) throw new TypeError("Dedicated hardware probe requires one request.");
    const model = parseDedicatedHardwareModelRequest(parameters[0]);
    const controller = requireDedicatedHardwareController();
    controller.probe(model);
    return controller.snapshot();
  });
  ipcMain.handle(DESKTOP_CHANNELS.dedicatedHardwareRecoverKeymap, async (event, ...parameters: unknown[]) => {
    assertDedicatedHardwareSender(event, { focused: true });
    if (parameters.length !== 1) throw new TypeError("Dedicated hardware keymap recovery requires one request.");
    const model = parseDedicatedHardwareKeymapRecoveryRequest(parameters[0]);
    dedicatedHardwareTaskFocusFence.clear();
    return requireDedicatedHardwareController().recoverKeymap(model);
  });
  ipcMain.handle(DESKTOP_CHANNELS.dedicatedHardwareSetPreview, (event, ...parameters: unknown[]) => {
    if (parameters.length !== 1) throw new TypeError("Dedicated hardware preview requires one request.");
    const request = parseDedicatedHardwarePreviewRequest(parameters[0]);
    const ownerWindow = assertDedicatedHardwareSender(event, { focused: request.enabled });
    installDedicatedHardwareWindowLifecycle(ownerWindow);
    const previewOwner = dedicatedHardwareWindowLifecycles.get(event.sender)?.currentPreviewOwner();
    if (previewOwner === undefined) throw new Error("Dedicated hardware preview owner is unavailable.");
    dedicatedHardwareTaskFocusFence.clear();
    requireDedicatedHardwareController().setPreview(request.model, previewOwner, request.enabled);
  });
  ipcMain.handle(DESKTOP_CHANNELS.dedicatedHardwarePublishTasks, (event, ...parameters: unknown[]) => {
    assertDedicatedHardwareSender(event, { mainOnly: true });
    if (parameters.length !== 2) throw new TypeError("Dedicated hardware tasks require their current Document and catalog.");
    const documentOccurrence = assertCurrentMainApplicationDocumentSender(event, parameters[0]);
    const owner = dedicatedHardwareCatalogOwner;
    if (owner === undefined || owner.contents !== event.sender || owner.documentOccurrence !== documentOccurrence) {
      throw new Error("Dedicated hardware tasks require their current Document owner.");
    }
    requireDedicatedHardwareController().publishTasks(parameters[1], owner);
  });
  ipcMain.handle(DESKTOP_CHANNELS.dedicatedHardwareAcknowledgeTaskFocus, (event, ...parameters: unknown[]) => {
    const owner = assertDedicatedHardwareSender(event, { mainOnly: true });
    if (parameters.length !== 1) throw new TypeError("Dedicated hardware task focus requires one acknowledgement.");
    const acknowledgement = parseDedicatedHardwareTaskFocusAcknowledgement(parameters[0]);
    if (!dedicatedHardwareTaskFocusFence.consume(
      event.sender,
      acknowledgement.focusRequestId,
      acknowledgement.task
    )) return false;
    if (!isDedicatedHardwareActionWindowReady(owner) || owner !== mainWindow) return false;
    owner.show();
    owner.focus();
    return true;
  });
  ipcMain.handle(DESKTOP_CHANNELS.dedicatedHardwareOpenInputSettings, (event, ...parameters: unknown[]) => {
    assertDedicatedHardwareSender(event, { focused: true });
    if (parameters.length !== 0) throw new TypeError("Dedicated hardware input settings do not accept parameters.");
    return dedicatedHardwarePermissionRecovery.openSettings();
  });
  ipcMain.on(DESKTOP_CHANNELS.nativeTaskStatusGetAvailability, (event) => {
    if (nativeTaskStatusSupported && isTrustedDesktopIpcSender(event)) {
      nativeTaskStatusRequestedRevision.set(event.sender, nativeTaskStatusProjectionRevision);
      event.returnValue = nativeTaskStatusProjectionRevision;
    } else event.returnValue = null;
  });
  ipcMain.handle(DESKTOP_CHANNELS.nativeTaskStatusGetSettings, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 0) throw new TypeError("Native task-status settings get does not accept parameters.");
    const store = requireDesktopNativeTaskStatusSettings();
    await store.initialize();
    return store.get();
  });
  ipcMain.handle(DESKTOP_CHANNELS.nativeTaskStatusSetSettings, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 1) throw new TypeError("Native task-status settings require one exact object.");
    return commitDesktopNativeTaskStatusSettings(parseDesktopNativeTaskStatusSettings(parameters[0]));
  });
  ipcMain.handle(DESKTOP_CHANNELS.nativeTaskStatusGetDisplays, (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 0) throw new TypeError("Native task-status displays do not accept parameters.");
    if (!nativeTaskStatusSupported) throw new Error("Native task status is not supported on this system.");
    return desktopNativeTaskStatusDisplays();
  });
  ipcMain.handle(DESKTOP_CHANNELS.nativeTaskStatusPreviewSound, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 1) throw new TypeError("Native task-status sound preview requires one exact choice.");
    if (!nativeTaskStatusSupported) throw new Error("Native task status is not supported on this system.");
    await playDesktopNativeTaskStatusSound(parseDesktopNativeTaskStatusSoundChoice(parameters[0]));
  });
  ipcMain.handle(DESKTOP_CHANNELS.nativeTaskStatusSelectSoundFile, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 0) throw new TypeError("Native task-status sound selection does not accept parameters.");
    if (!nativeTaskStatusSupported) throw new Error("Native task status is not supported on this system.");
    const owner = BrowserWindow.fromWebContents(event.sender) ?? mainWindow;
    const options: OpenDialogOptions = {
      properties: ["openFile"],
      filters: [{ name: "Audio", extensions: ["mp3", "wav", "wave", "aiff", "aif", "m4a", "caf"] }]
    };
    const result = owner === undefined || owner.isDestroyed()
      ? await dialog.showOpenDialog(options)
      : await dialog.showOpenDialog(owner, options);
    const path = result.canceled ? null : result.filePaths[0] ?? null;
    return Object.freeze({ path, name: path === null ? null : basename(path) });
  });
  ipcMain.handle(DESKTOP_CHANNELS.nativeTaskStatusPublish, (event, ...parameters: unknown[]) => {
    assertCurrentMainApplicationDocumentSender(event, parameters[0]);
    if (parameters.length !== 3) throw new TypeError("Native task-status publication requires the current occurrence, projection and snapshot.");
    assertNativeTaskStatusProjectionRevision(parameters[1]);
    macNativeTaskStatusHost?.publish(parseDesktopNativeTaskStatusSnapshot(parameters[2]));
  });
  ipcMain.handle(DESKTOP_CHANNELS.nativeTaskStatusFocusTask, (event, ...parameters: unknown[]) => {
    assertCurrentMainApplicationDocumentSender(event, parameters[0]);
    assertNativeTaskStatusProjectionRevision(parameters[1]);
    const [, , sessionId, partnerId, token] = parameters;
    if (parameters.length !== 5 || typeof sessionId !== "string"
      || partnerId !== undefined && (typeof partnerId !== "string" || !partnerId || partnerId.length > 256)
      || token !== undefined && (typeof token !== "string" || !token || token.length > 2048)) {
      throw new TypeError("Invalid native task focus request.");
    }
    return focusNativeTaskWindow(event.sender, sessionId, partnerId, token);
  });
  ipcMain.handle(DESKTOP_CHANNELS.nativeTaskStatusFocusGroup, (event, ...parameters: unknown[]) => {
    assertCurrentMainApplicationDocumentSender(event, parameters[0]);
    assertNativeTaskStatusProjectionRevision(parameters[1]);
    const target = parameters[2];
    if (parameters.length !== 3 || !isDesktopPartnerWindowOwner(target) || target.kind !== "group" || !target.messageLink) {
      throw new TypeError("Native group focus requires an exact message on its bound node.");
    }
    if (!requireDesktopNativeTaskStatusSettings().get().enabled) throw new Error("Native task status is disabled.");
    const window = groupAlertWindow(partnerWindows.values(), target);
    if (!window) {
      if (!showCurrentMainWindowOwner(event.sender)) throw new Error("The main window is unavailable.");
      return false;
    }
    if (!canRevealApplicationWindow()) throw new Error("The group window is unavailable.");
    // Preserve the address for windows still booting. Only this window can read its own binding.
    const binding = partnerWindows.get(window.webContents)!;
    binding.owner = Object.freeze({ ...binding.owner, messageLink: target.messageLink });
    window.webContents.send(DESKTOP_CHANNELS.partnerWindowMessage);
    showWindowFromTray(window);
    promoteExternalWindowActivation(process.platform, app, window);
    return true;
  });
  ipcMain.handle(DESKTOP_CHANNELS.nativeTaskStatusPublishGroups, (event, ...parameters: unknown[]) => {
    assertCurrentMainApplicationDocumentSender(event, parameters[0]);
    if (parameters.length !== 3) throw new TypeError("Group activity requires the current occurrence, projection and group list.");
    assertNativeTaskStatusProjectionRevision(parameters[1]);
    return macNativeTaskStatusHost?.publishGroups(parseNativeTaskStatusGroups(parameters[2])) === true;
  });
  ipcMain.handle(DESKTOP_CHANNELS.nativeTaskStatusAcknowledgeFocus, (event, ...parameters: unknown[]) => {
    assertCurrentMainApplicationDocumentSender(event, parameters[0]);
    if (parameters.length !== 3 || typeof parameters[2] !== "string"
      || parameters[2].length > 2048) throw new TypeError("Native task focus acknowledgement requires its current owner and entry.");
    const ids = parseDesktopNativeTaskStatusVisibleSessionIds([parameters[1]]);
    macNativeTaskStatusHost?.acknowledgeFocus(ids[0]!, parameters[2]);
  });
  ipcMain.handle(DESKTOP_CHANNELS.nativeTaskStatusCompletionResult, (event, ...parameters: unknown[]) => {
    assertCurrentMainApplicationDocumentSender(event, parameters[0]);
    if (parameters.length !== 4 || typeof parameters[2] !== "string" || parameters[2].length > 2048
      || typeof parameters[3] !== "boolean") throw new TypeError("Native completion requires its original entry and a definitive result.");
    const ids = parseDesktopNativeTaskStatusVisibleSessionIds([parameters[1]]);
    macNativeTaskStatusHost?.finishCompletion(ids[0]!, parameters[2], parameters[3]);
  });
  ipcMain.handle(DESKTOP_CHANNELS.nativeTaskStatusSetVisibleSessions, (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (event.sender === mainWindow?.webContents) {
      assertCurrentMainApplicationDocumentSender(event, parameters[0]);
    } else if (parameters[0] !== undefined || !sessionWindows.hasContents(event.sender)
      && partnerWindows.get(event.sender)?.owner.kind !== "private") {
      throw new Error("Native task-status visibility is restricted to application task windows.");
    }
    if (parameters.length !== 3) throw new TypeError("Native task-status visibility requires the current projection and task list.");
    assertNativeTaskStatusProjectionRevision(parameters[1]);
    const ids = parseDesktopNativeTaskStatusVisibleSessionIds(parameters[2]);
    const owner = partnerWindows.get(event.sender)?.owner;
    if (owner && (ids.length > 1 || ids.some(key => {
      const address = taskAlertAddress(key);
      return !address || address.profileId !== owner.profileId || address.serverId !== owner.serverId;
    }))) throw new Error("A private window can report only its own active node.");
    setDesktopNativeTaskStatusVisibility(event.sender, ids);
  });
  ipcMain.handle(DESKTOP_CHANNELS.keepAwakeGet, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 0) throw new TypeError("Desktop keep-awake get does not accept parameters.");
    return requireDesktopKeepAwakeCoordinator().get();
  });
  registerDesktopLoginItemIpc({ app, ipc: ipcMain, platform: process.platform, executable: process.execPath, assertSource: assertTrustedIpcSender });
  if (desktopMenuBar === undefined) throw new Error("Menu bar settings are not initialized.");
  registerDesktopSetupAppearanceIpc(ipcMain, desktopSetupAppearance, assertCurrentMainApplicationDocumentSender);
  registerMenuBarIpc({ ipc: ipcMain, menuBar: desktopMenuBar,
    assertSource: assertTrustedIpcSender, assertDocument: assertCurrentMainApplicationDocumentSender });
  ipcMain.handle(DESKTOP_CHANNELS.keepAwakeSet, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 1 || typeof parameters[0] !== "boolean") {
      throw new TypeError("Desktop keep-awake set requires one boolean.");
    }
    const result = await requireDesktopKeepAwakeCoordinator().setEnabled(parameters[0]);
    return result.settings;
  });
  const awayGuardRequest = <T>(action: (owner: BrowserWindow, assertCurrent: () => void, args: unknown[]) => Promise<T>) =>
    async (event: IpcMainInvokeEvent, occurrence: unknown, ...args: unknown[]) => {
      const owner = mainWindow;
      if (!owner) throw new Error("DESKTOP_PRIVACY_UNAVAILABLE");
      const assertCurrent = () => {
        if (quitting || owner.isDestroyed() || owner !== mainWindow) throw new Error("DESKTOP_PRIVACY_UNAVAILABLE");
        assertCurrentMainApplicationDocumentSender(event, occurrence);
      };
      assertCurrent();
      const result = await action(owner, assertCurrent, args);
      assertCurrent();
      return result;
    };
  ipcMain.handle(DESKTOP_CHANNELS.awayGuardGet, awayGuardRequest(async (_owner, _current, parameters) => {
    if (parameters.length !== 0) throw new TypeError("Away Guard get does not accept parameters.");
    const guard = desktopAwayGuard ?? linuxAwayGuard;
    if (guard === undefined) {
      return { available: false, enabled: false, delaySeconds: null, appearance: "default" as const, permission: "unknown" as const };
    }
    return guard.getState();
  }));
  ipcMain.handle(DESKTOP_CHANNELS.awayGuardSetEnabled, awayGuardRequest(async (_owner, _current, parameters) => {
    if (parameters.length !== 1 || typeof parameters[0] !== "boolean") {
      throw new TypeError("Away Guard set-enabled requires one boolean.");
    }
    const guard = desktopAwayGuard ?? linuxAwayGuard;
    if (guard === undefined) {
      return { available: false, enabled: false, delaySeconds: null, appearance: "default" as const, permission: "unknown" as const };
    }
    return guard.setEnabled(parameters[0]);
  }));
  ipcMain.handle(DESKTOP_CHANNELS.awayGuardSetDelay, awayGuardRequest(async (_owner, _current, parameters) => {
    if (parameters.length !== 1 || (parameters[0] !== null && !isAwayGuardDelaySeconds(parameters[0]))) {
      throw new TypeError("Away Guard set-delay requires a valid delay or null.");
    }
    const guard = desktopAwayGuard ?? linuxAwayGuard;
    if (guard === undefined) {
      return { available: false, enabled: false, delaySeconds: null, appearance: "default" as const, permission: "unknown" as const };
    }
    return guard.setDelay(parameters[0]);
  }));
  ipcMain.handle(DESKTOP_CHANNELS.awayGuardSetAppearance, awayGuardRequest(async (_owner, current, parameters) => {
    if (parameters.length !== 1 || !isAwayGuardAppearance(parameters[0])) {
      throw new TypeError("Invalid privacy screen appearance.");
    }
    if (!desktopAwayGuard) throw new Error("DESKTOP_PRIVACY_UNAVAILABLE");
    return desktopAwayGuard.setAppearance(parameters[0], current);
  }));
  ipcMain.handle(DESKTOP_CHANNELS.awayGuardChooseImage, awayGuardRequest(async (owner, current, parameters) => {
    if (parameters.length !== 0 || !desktopAwayGuard) throw new Error("DESKTOP_PRIVACY_UNAVAILABLE");
    return desktopAwayGuard.chooseImage(owner, current);
  }));
  ipcMain.handle(DESKTOP_CHANNELS.awayGuardClearImage, awayGuardRequest(async (_owner, current, parameters) => {
    if (parameters.length !== 0 || !desktopAwayGuard) throw new Error("DESKTOP_PRIVACY_UNAVAILABLE");
    return desktopAwayGuard.clearImage(current);
  }));
  ipcMain.handle(DESKTOP_CHANNELS.awayGuardPreview, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 0) throw new TypeError("Away Guard preview does not accept parameters.");
    if (desktopAwayGuard === undefined) return { ok: false as const, reason: "unavailable" as const };
    return desktopAwayGuard.preview();
  });
  ipcMain.handle(DESKTOP_CHANNELS.awayGuardShortcutConfigure, (event, occurrence: unknown, accelerator: unknown) => {
    if (quitting
      || !(accelerator === null || (typeof accelerator === "string" && accelerator.length <= 96
        && /^(?:(?:Ctrl|Control|Alt|Command|CommandOrControl|Super|Meta|Shift)\+){1,4}[\x20-\x7e]+$/u.test(accelerator)))) {
      throw new Error("Away Guard shortcut configuration is invalid.");
    }
    assertCurrentMainApplicationDocumentSender(event, occurrence);
    if (desktopAwayGuard === undefined) return accelerator === null;
    return desktopAwayGuard.configureShortcut(accelerator);
  });
  ipcMain.handle(DESKTOP_CHANNELS.microphoneGetPermission, (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 0) throw new TypeError("Desktop microphone permission does not accept parameters.");
    return desktopMicrophonePermissionSnapshot();
  });
  ipcMain.handle(DESKTOP_CHANNELS.microphoneOpenSettings, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 0) throw new TypeError("Desktop microphone settings do not accept parameters.");
    return openDesktopMicrophoneSettings();
  });
  ipcMain.handle(DESKTOP_CHANNELS.waylandVoiceStatus, (event, ...parameters: unknown[]) => {
    assertGlobalVoiceSettingsSender(event);
    if (parameters.length !== 0) throw new TypeError("Reading system shortcuts does not accept parameters.");
    return waylandVoice?.status();
  });
  ipcMain.handle(DESKTOP_CHANNELS.waylandVoiceConfigure, (event, ...parameters: unknown[]) => {
    assertFocusedGlobalVoiceSettingsSender(event);
    if (parameters.length !== 0) throw new TypeError("System shortcut setup does not accept parameters.");
    return waylandVoice?.configure() ?? "failed";
  });
  ipcMain.handle(DESKTOP_CHANNELS.globalVoiceSetShortcut, (event, ...parameters: unknown[]) => {
    assertGlobalVoiceSettingsSender(event);
    if (parameters.length !== 1) throw new TypeError("Global voice shortcut requires one preference.");
    return registerGlobalVoiceShortcut(parameters[0]);
  });
  ipcMain.handle(DESKTOP_CHANNELS.globalVoiceShortcutCaptureStart, (event, ...parameters: unknown[]) => {
    assertGlobalVoiceSettingsSender(event);
    if (parameters.length !== 0) throw new TypeError("Global voice shortcut capture does not accept parameters.");
    return startGlobalVoiceShortcutCapture(event.sender);
  });
  ipcMain.handle(DESKTOP_CHANNELS.globalVoiceShortcutCaptureStop, (event, ...parameters: unknown[]) => {
    assertGlobalVoiceSettingsSender(event);
    if (parameters.length !== 0) throw new TypeError("Global voice shortcut capture does not accept parameters.");
    stopGlobalVoiceShortcutCapture(event.sender);
  });
  ipcMain.handle(DESKTOP_CHANNELS.globalVoiceConsumeShortcutRecoveryFailure, (event, ...parameters: unknown[]) => {
    assertGlobalVoiceOwnerSender(event);
    if (parameters.length !== 0) throw new TypeError("Global voice shortcut recovery status does not accept parameters.");
    return consumeGlobalVoiceShortcutRecoveryFailure(event.sender);
  });
  ipcMain.handle(DESKTOP_CHANNELS.globalVoiceSetMuteSystemAudio, (event, ...parameters: unknown[]) => {
    assertGlobalVoiceOwnerSender(event);
    if (parameters.length !== 1 || typeof parameters[0] !== "boolean") {
      throw new TypeError("System audio preference requires one boolean.");
    }
    setGlobalVoiceMuteSystemAudio(parameters[0]);
  });
  ipcMain.handle(DESKTOP_CHANNELS.globalVoicePublishStatus, (event, ...parameters: unknown[]) => {
    assertGlobalVoiceOwnerSender(event);
    if (parameters.length !== 1) throw new TypeError("Global voice status requires one projection.");
    const status = parseDesktopGlobalVoiceStatus(parameters[0]);
    const generation = Number(status.generation);
    if (status.state === "idle") {
      if (generation > 0) resetGlobalVoicePresentation(generation);
      return;
    }
    const recording = globalVoiceInputLease.snapshot();
    if (recording.state === "idle" || recording.generation !== generation
      || globalVoiceActiveGeneration !== generation) return;
    if (status.state === "error") {
      if (failGlobalVoiceGeneration(generation, status.errorKind)) showGlobalVoiceOverlay();
      return;
    }
    if (globalVoiceCancellingGeneration === generation) return;
    if (!mayAcceptGlobalVoiceStatus(status)) return;
    setGlobalVoiceStatus(status);
    showGlobalVoiceOverlay();
  });
  ipcMain.handle(DESKTOP_CHANNELS.globalVoiceCommit, async (event, ...parameters: unknown[]) => {
    assertGlobalVoiceOwnerSender(event);
    if (parameters.length !== 1) throw new TypeError("Global voice commit requires one result.");
    const request = parseDesktopGlobalVoiceCommitRequest(parameters[0]);
    if (globalVoiceAdmissionUnavailable()) return false;
    const generation = Number(request.generation);
    const recording = globalVoiceInputLease.snapshot();
    const fence = globalVoiceCommitFence;
    if (globalVoiceActiveGeneration !== generation || recording.state === "idle"
      || recording.generation !== generation || fence?.generation !== generation
      || fence.state !== "open") return false;
    fence.state = "pending";
    const hardwareVoice = recording.source === "hardware";
    const capturedShortcut = (process.platform === "darwin" || fence.replay) && recording.source === "shortcut";
    const systemVoice = dedicatedHardwareSystemVoiceController;
    if ((hardwareVoice && (systemVoice === undefined || !systemVoice.hasTargetForActiveRecording()))
      || (capturedShortcut && !macShortcutVoicePasteTarget.hasTarget(generation))) {
      fence.state = "consumed";
      failGlobalVoiceGeneration(generation, "insertion");
      return false;
    }
    setGlobalVoiceStatus({
      state: "submitting",
      generation: request.generation,
      transcript: request.text.slice(0, 4_096)
    });
    try {
      const result = hardwareVoice
        ? await externalTextInsertionCoordinator.insertCaptured(request.text, {
          clipboard,
          paste: () => systemVoice!.postPasteForActiveRecording()
        })
        : capturedShortcut ? await externalTextInsertionCoordinator.insertCaptured(request.text, {
          clipboard,
          paste: () => macShortcutVoicePasteTarget.paste(generation)
        }) : await externalTextInsertionCoordinator.insertForeground(request.text, {
          clipboard,
          platform: process.platform,
          runCommand: runBoundedHostCommand
        });
      // A paste is not complete until the process-wide clipboard transaction
      // either restores the prior owner or observes that a new owner replaced
      // it. Restoration failure keeps the coordinator unavailable.
      await result.restored;
      if (!globalVoiceGenerationIsCurrent(generation)
        || globalVoiceActiveGeneration !== generation
        || globalVoiceCommitFence !== fence
        || fence.state !== "pending") return false;
      if (!result.inserted) {
        fence.state = "consumed";
        failGlobalVoiceGeneration(generation, "insertion");
        return false;
      }
      fence.state = "consumed";
      return resetGlobalVoicePresentation(generation);
    } catch {
      if (globalVoiceGenerationIsCurrent(generation)
        && globalVoiceActiveGeneration === generation
        && globalVoiceCommitFence === fence
        && fence.state === "pending") {
        fence.state = "consumed";
        failGlobalVoiceGeneration(generation, "insertion");
      }
      return false;
    }
  });
  ipcMain.handle(DESKTOP_CHANNELS.globalVoiceGetAccessibility, (event, ...parameters: unknown[]) => {
    assertGlobalVoiceSettingsSender(event);
    if (parameters.length !== 0) throw new TypeError("Global voice accessibility status does not accept parameters.");
    return globalVoiceAccessibilitySnapshot();
  });
  ipcMain.handle(DESKTOP_CHANNELS.globalVoiceOpenAccessibility, async (event, ...parameters: unknown[]) => {
    assertGlobalVoiceSettingsSender(event);
    if (parameters.length !== 0) throw new TypeError("Global voice accessibility settings do not accept parameters.");
    return openGlobalVoiceAccessibilitySettings();
  });
  ipcMain.handle(DESKTOP_CHANNELS.globalVoiceGetInputMonitoring, (event, ...parameters: unknown[]) => {
    assertGlobalVoiceSettingsSender(event);
    if (parameters.length !== 0) throw new TypeError("Global voice input monitoring status does not accept parameters.");
    return globalVoiceInputMonitoringSnapshot();
  });
  ipcMain.handle(DESKTOP_CHANNELS.globalVoiceOpenInputMonitoring, (event, ...parameters: unknown[]) => {
    assertFocusedGlobalVoiceSettingsSender(event);
    if (parameters.length !== 0) throw new TypeError("Global voice input monitoring settings do not accept parameters.");
    return openGlobalVoiceInputMonitoringSettings();
  });
  ipcMain.handle(DESKTOP_CHANNELS.globalVoiceGetStatus, (event, ...parameters: unknown[]) => {
    assertGlobalVoiceOverlaySender(event);
    if (parameters.length !== 0) throw new TypeError("Global voice overlay status does not accept parameters.");
    return globalVoiceStatus;
  });
  ipcMain.handle(DESKTOP_CHANNELS.globalVoiceOverlayGetLocale, (event, ...parameters: unknown[]) => {
    assertGlobalVoiceOverlaySender(event);
    if (parameters.length !== 0) throw new TypeError("Global voice overlay locale does not accept parameters.");
    return applicationMenuLocale;
  });
  ipcMain.handle(DESKTOP_CHANNELS.globalVoiceOverlayAction, (event, ...parameters: unknown[]) => {
    assertGlobalVoiceOverlaySender(event);
    if (parameters.length !== 1 || (parameters[0] !== "cancel" && parameters[0] !== "retry")) {
      throw new TypeError("Global voice overlay action is invalid.");
    }
    if (parameters[0] === "cancel") {
      const recording = globalVoiceInputLease.snapshot();
      if (recording.state !== "idle") {
        globalVoiceInputLease.cancelAll();
      } else {
        const generation = currentGlobalVoiceGeneration();
        if (generation !== undefined) resetGlobalVoicePresentation(generation);
      }
      return;
    }
    const retry = globalVoiceRetry;
    if (retry === undefined || globalVoiceStatus.state !== "error"
      || (retry.source !== "shortcut" && globalVoiceStatus.errorKind !== "retryAudio")
      || globalVoiceStatus.generation !== globalVoiceGenerationValue(retry.failedGeneration)
      || globalVoiceInputLease.snapshot().state !== "idle") return;
    const pressed = pressGlobalVoiceInput("shortcut");
    if (!pressed.accepted || pressed.effect !== "start") return;
    globalVoiceStartModes.set(pressed.lease.recordingGeneration, globalVoiceStatus.errorKind === "retryAudio" ? "replay" : "retry");
    globalVoiceInputLease.release(pressed.lease, "tap");
  });
  ipcMain.handle(DESKTOP_CHANNELS.chooseFiles, async (event) => {
    assertTrustedIpcSender(event);
    const owner = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const options = { properties: ["openFile", "multiSelections"] as Array<"openFile" | "multiSelections"> };
    const selection = owner === undefined
      ? await dialog.showOpenDialog(options)
      : await dialog.showOpenDialog(owner, options);
    if (selection.canceled) return [];
    if (selection.filePaths.length > MAXIMUM_ATTACHMENT_FILES) {
      throw new Error(`No more than ${MAXIMUM_ATTACHMENT_FILES} attachments may be selected at once.`);
    }
    const files = [];
    let batchBytes = 0;
    for (const path of selection.filePaths) {
      const bytes = await readRegularFileSnapshot(path, MAXIMUM_ATTACHMENT_BYTES);
      batchBytes += bytes.byteLength;
      if (batchBytes > MAXIMUM_ATTACHMENT_BATCH_BYTES) {
        throw new Error("The selected attachment batch exceeds 256 MiB.");
      }
      files.push({
        name: basename(path) || "attachment",
        mediaType: mediaTypeForPath(path),
        bytes
      });
    }
    return files;
  });
  ipcMain.handle(DESKTOP_CHANNELS.choosePortableSessionFile, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 0) throw new TypeError("Portable task package selection does not accept parameters.");
    const owner = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const options = {
      properties: ["openFile"] as Array<"openFile">,
      filters: [{ name: "Joko task package", extensions: ["jshare"] }]
    };
    const selection = owner === undefined
      ? await dialog.showOpenDialog(options)
      : await dialog.showOpenDialog(owner, options);
    const path = selection.canceled ? undefined : selection.filePaths[0];
    if (path === undefined) return undefined;
    return {
      name: basename(path) || "task.jshare",
      mediaType: "application/vnd.joko.session",
      bytes: await readRegularFileSnapshot(path, MAXIMUM_NATIVE_FILE_BYTES)
    };
  });
  ipcMain.handle(DESKTOP_CHANNELS.choosePortableSessionSave, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    const [requestId, title] = parameters;
    if (parameters.length !== 2 || !isPortableSessionSaveRequestId(requestId) || typeof title !== "string") {
      throw new TypeError("Portable task save selection requires a request identity and task title.");
    }
    const owner = trustedApplicationWindowForContents(event.sender);
    if (owner === undefined) throw new Error("The portable task save window is no longer available.");
    return portableSessionSave.choose(nativeFileActionScope(event), requestId, async () => {
      const selection = await dialog.showSaveDialog(owner, {
        defaultPath: portableSessionSaveName(title),
        filters: [{ name: "Joko task package", extensions: ["jshare"] }]
      });
      return selection.canceled ? undefined : selection.filePath;
    });
  });
  ipcMain.handle(DESKTOP_CHANNELS.commitPortableSessionSave, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    const [requestId, bytes] = parameters;
    if (parameters.length !== 2 || !isPortableSessionSaveRequestId(requestId) || !(bytes instanceof Uint8Array)
      || bytes.byteLength === 0 || bytes.byteLength > MAXIMUM_NATIVE_FILE_BYTES) {
      throw new TypeError("Portable task save requires a request identity and valid package bytes.");
    }
    const scope = nativeFileActionScopes.get(event.sender);
    const owner = trustedApplicationWindowForContents(event.sender);
    if (scope === undefined || owner === undefined) throw new Error("The portable task save window is no longer available.");
    const receipt = await portableSessionSave.commit(scope, requestId, bytes, MAXIMUM_NATIVE_FILE_BYTES);
    if (scope.isCurrent()) reportNativeSaveFinalization(owner, receipt);
    return true;
  });
  ipcMain.handle(DESKTOP_CHANNELS.cancelPortableSessionSave, (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    const [requestId] = parameters;
    if (parameters.length !== 1 || !isPortableSessionSaveRequestId(requestId)) {
      throw new TypeError("Portable task save cancellation requires a request identity.");
    }
    const scope = nativeFileActionScopes.get(event.sender);
    if (scope !== undefined) portableSessionSave.cancel(scope, requestId);
  });
  ipcMain.handle(DESKTOP_CHANNELS.saveFile, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 1) throw new TypeError("Native file save requires one request object.");
    const request = parseDesktopSaveFileRequest(parameters[0]);
    const owner = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const extension = desktopFileExtension(request.name);
    const options = {
      defaultPath: request.name,
      ...(extension === undefined ? {} : { filters: [{ name: "Joko file", extensions: [extension] }] })
    };
    if (externalPackagedE2e) recordPackagedSmokeProgress("native_file_save_entered");
    try {
      const selection = owner === undefined
        ? await dialog.showSaveDialog(options)
        : await dialog.showSaveDialog(owner, options);
      if (externalPackagedE2e) {
        const path = selection.filePath;
        const normalized = path === undefined ? undefined : resolve(path);
        recordPackagedSmokeProgress(`native_file_save_selection ${JSON.stringify({
          canceled: selection.canceled, hasFilePath: path !== undefined,
          normalizedAbsolute: path !== undefined && isAbsolute(path) && normalized === path,
          selectedDefaultName: path !== undefined && basename(path) === request.name,
          selectedPathSha256: normalized === undefined ? undefined : createHash("sha256")
            .update(process.platform === "win32" ? normalized.toLowerCase() : normalized).digest("hex")
        })}`);
      }
      if (selection.canceled || selection.filePath === undefined) return false;
      assertTrustedIpcSender(event);
      const destination = await captureUserSelectedFile(selection.filePath);
      const receipt = await atomicWriteUserSelectedFile(destination, request.bytes, MAXIMUM_NATIVE_FILE_BYTES, () => { assertTrustedIpcSender(event); });
      reportNativeSaveFinalization(owner, receipt);
      if (externalPackagedE2e) recordPackagedSmokeProgress("native_file_save_completed");
      return true;
    } catch (error) {
      if (externalPackagedE2e) {
        const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
        recordPackagedSmokeProgress(`native_file_save_failed ${JSON.stringify({
          code: typeof code === "string" && /^[A-Z_]{1,64}$/u.test(code) ? code : "unclassified"
        })}`);
      }
      throw error;
    }
  });
  ipcMain.handle(DESKTOP_CHANNELS.copyFile, (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 1) throw new TypeError("Native file copy requires one request object.");
    return getNativeFileClipboard().copy(parameters[0], nativeFileActionScope(event));
  });
  ipcMain.handle(DESKTOP_CHANNELS.cancelFileCopy, (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 1 || typeof parameters[0] !== "string") throw new TypeError("Native file copy cancellation requires one identity.");
    const scope = nativeFileActionScopes.get(event.sender);
    if (scope !== undefined) nativeFileClipboard?.cancel(parameters[0], scope.id);
  });
  ipcMain.handle(DESKTOP_CHANNELS.roomHtmlOpen, (event, request: unknown) => {
    assertFocusedTrustedIpcSender(event); return roomHtmlWindows.open(request, nativeFileActionScope(event));
  });
  ipcMain.handle(DESKTOP_CHANNELS.roomHtmlRenew, (event, id: unknown) => {
    assertTrustedIpcSender(event); return roomHtmlWindows.renew(id, nativeFileActionScope(event));
  });
  ipcMain.handle(DESKTOP_CHANNELS.roomHtmlClose, (event, id: unknown) => {
    assertTrustedIpcSender(event); roomHtmlWindows.close(id, nativeFileActionScope(event));
  });
  ipcMain.handle(DESKTOP_CHANNELS.openFile, (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 1) throw new TypeError("Native file open requires one request object.");
    nativeFileOpener ??= new NativeFileOpener({
      directory: join(app.getPath("userData"), "opened-files"),
      openPath: (path) => shell.openPath(path)
    });
    return nativeFileOpener.open(parameters[0], nativeFileActionScope(event));
  });
  ipcMain.handle(DESKTOP_CHANNELS.thumbnailDraftFile, (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 1 || (process.platform !== "win32" && process.platform !== "darwin")) return undefined;
    const scope = nativeFileActionScope(event);
    return readNativeDraftFileThumbnail(parameters[0], {
      temporaryDirectory: app.getPath("temp"),
      isCurrent: () => scope.isCurrent(),
      render: async path => {
        const side = NATIVE_DRAFT_THUMBNAIL_SIDE;
        const image = await nativeImage.createThumbnailFromPath(path, { width: side, height: side });
        if (image.isEmpty()) return undefined;
        const { width, height } = image.getSize();
        const scale = side / Math.max(width, height);
        const pixels = scale >= 1 ? image : image.resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) });
        const png = pixels.toPNG();
        return png.byteLength <= NATIVE_DRAFT_THUMBNAIL_PNG_BYTES ? `data:image/png;base64,${png.toString("base64")}` : undefined;
      }
    });
  });
  ipcMain.handle(DESKTOP_CHANNELS.listOpenWithApps, (event, ...parameters: unknown[]) => {
    if (parameters.length !== 1) throw new TypeError("Open-with application listing requires one request object.");
    const scope = desktopOpenWithActionScope(event, openWithDocumentOccurrence(parameters[0]));
    windowsOpenWithApps ??= createWindowsOpenWithApps();
    return windowsOpenWithApps.list(parameters[0], scope);
  });
  ipcMain.handle(DESKTOP_CHANNELS.retireOpenWithApps, (event, ...parameters: unknown[]) => {
    if (parameters.length !== 1) throw new TypeError("Open-with retirement requires one request object.");
    const scope = desktopOpenWithActionScope(event, openWithDocumentOccurrence(parameters[0]));
    windowsOpenWithApps ??= createWindowsOpenWithApps();
    windowsOpenWithApps.retire(parameters[0], scope);
  });
  ipcMain.handle(DESKTOP_CHANNELS.openFileWithApp, (event, ...parameters: unknown[]) => {
    if (parameters.length !== 1) throw new TypeError("Native file open-with requires one request object.");
    const scope = desktopOpenWithActionScope(event, openWithDocumentOccurrence(parameters[0]));
    windowsOpenWithApps ??= createWindowsOpenWithApps();
    nativeFileOpener ??= new NativeFileOpener({
      directory: join(app.getPath("userData"), "opened-files"),
      openPath: (path) => shell.openPath(path)
    });
    const owner = windowsOpenWithApps;
    return nativeFileOpener.openWith(parameters[0], scope, (request) => owner.claim(request, scope));
  });
  ipcMain.handle(DESKTOP_CHANNELS.cancelFileOpen, (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if ((parameters.length !== 1 && parameters.length !== 2) || typeof parameters[0] !== "string") {
      throw new TypeError("Native file open cancellation requires one identity.");
    }
    const scope = nativeFileActionScopes.get(event.sender);
    if (scope !== undefined) nativeFileOpener?.cancel(parameters[0], scope.id);
    if (parameters.length === 2) {
      const openWithScope = desktopOpenWithActionScope(event, parameters[1]);
      nativeFileOpener?.cancel(parameters[0], openWithScope.id);
    }
  });
  ipcMain.handle(DESKTOP_CHANNELS.revealArtifactSource, (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 1) throw new TypeError("Artifact source reveal requires one request object.");
    nativeArtifactSourceRevealer ??= new NativeArtifactSourceRevealer({
      resolvePath: async (request, signal) => resolveManagedArtifactSource({
        ...managedDesktopHostAuthority(request.profileId, request.serverId, signal),
        sessionId: request.sessionId,
        artifactId: request.artifactId
      }),
      revealPath: (path) => shell.showItemInFolder(path)
    });
    return nativeArtifactSourceRevealer.reveal(parameters[0], nativeFileActionScope(event));
  });
  ipcMain.handle(DESKTOP_CHANNELS.cancelArtifactSourceReveal, (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 1 || typeof parameters[0] !== "string") {
      throw new TypeError("Artifact source reveal cancellation requires one identity.");
    }
    const scope = nativeFileActionScopes.get(event.sender);
    if (scope !== undefined) nativeArtifactSourceRevealer?.cancel(parameters[0], scope.id);
  });
  ipcMain.handle(DESKTOP_CHANNELS.openWorkspaceFileSource, (event, ...parameters: unknown[]) => {
    const owner = assertFocusedTrustedIpcSender(event);
    if (parameters.length !== 1) throw new TypeError("An original Workspace file action requires one request object.");
    nativeWorkspaceFileSource ??= new NativeWorkspaceFileSource({
      resolveSource: async (request, signal) => {
        const authority = managedDesktopHostAuthority(request.profileId, request.serverId, signal);
        const source = await resolveManagedWorkspaceFileSource({
          ...authority,
          workspaceId: request.workspaceId,
          path: request.path,
          revision: request.revision,
          systemPreview: request.action === "preview"
        });
        return { ...source, isCurrent: () => authority.isAuthorityCurrent(authority.connection) };
      },
      openPath: (path) => shell.openPath(path),
      previewPath: (path, window, assertCurrent) => {
        if (!(window instanceof BrowserWindow)) throw new Error("The original Desktop preview window is unavailable.");
        return showNativeWorkspaceSystemPreview(path, window, resolve(app.isPackaged ? process.resourcesPath : sourceDirectory,
          "native-file-preview"), assertCurrent);
      }
    });
    return nativeWorkspaceFileSource.execute(parameters[0], nativeFileActionScope(event), owner);
  });
  ipcMain.handle(DESKTOP_CHANNELS.cancelWorkspaceFileSource, (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 1 || typeof parameters[0] !== "string") {
      throw new TypeError("Workspace file action cancellation requires one identity.");
    }
    const scope = nativeFileActionScopes.get(event.sender);
    if (scope !== undefined) nativeWorkspaceFileSource?.cancel(parameters[0], scope.id);
  });
  ipcMain.handle(DESKTOP_CHANNELS.saveWorkspaceDirectory, (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 1) throw new TypeError("A workspace directory download requires one request.");
    nativeWorkspaceDirectoryDownload ??= new NativeWorkspaceDirectoryDownload({
      downloadRoot: () => app.getPath("downloads"),
      revealPath: (path) => shell.showItemInFolder(path)
    });
    return nativeWorkspaceDirectoryDownload.save(parameters[0], nativeFileActionScope(event));
  });
  ipcMain.handle(DESKTOP_CHANNELS.cancelWorkspaceDirectoryDownload, (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 1 || typeof parameters[0] !== "string") throw new TypeError("A directory download cancellation requires one identity.");
    const scope = nativeFileActionScopes.get(event.sender);
    if (scope !== undefined) nativeWorkspaceDirectoryDownload?.cancel(parameters[0], scope.id);
  });
  ipcMain.handle(DESKTOP_CHANNELS.discoveryScan, async (event) => {
    assertTrustedIpcSender(event);
    return runDiscoveryScan();
  });
  ipcMain.handle(DESKTOP_CHANNELS.managedOrchestratorGetConnection, (event) => {
    assertTrustedIpcSender(event);
    return managedOrchestratorConnection;
  });
  ipcMain.handle(DESKTOP_CHANNELS.managedOrchestratorGetStatus, (event) => {
    assertTrustedIpcSender(event);
    return managedOrchestratorStatus;
  });
  ipcMain.handle(DESKTOP_CHANNELS.managedOrchestratorRetry, async (event) => {
    assertTrustedIpcSender(event);
    // Renderer transport failures can occur after Desktop previously reached
    // ready. A user retry must therefore re-probe/respawn the managed service,
    // not merely echo a stale ready snapshot.
    return beginManagedOrchestratorInitialization(true,
      managedOrchestratorStatus.state === "retryableError" && managedOrchestratorStatus.reason === "databaseCorrupted");
  });
  ipcMain.handle(DESKTOP_CHANNELS.managedOrchestratorAdoptConnection, async (event, connection: DesktopManagedOrchestratorConnection) => {
    assertTrustedIpcSender(event);
    return adoptManagedOrchestratorConnection(connection);
  });
  ipcMain.handle(DESKTOP_CHANNELS.managedOrchestratorCompleteLogout, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 0) throw new TypeError("Managed Orchestrator logout completion does not accept parameters.");
    return completeCurrentManagedOrchestratorLogout();
  });
  ipcMain.handle("joko:remote-settings:claim", (event, ...parameters: unknown[]) => {
    if (parameters.length !== 2 || typeof parameters[1] !== "string") throw new TypeError("Invalid settings navigation claim.");
    return remoteSettingsNavigation.claim(assertCurrentMainApplicationDocumentSender(event, parameters[0]), parameters[1]);
  });
  ipcMain.handle("joko:remote-settings:finish", (event, ...parameters: unknown[]) => {
    if (parameters.length !== 3 || typeof parameters[1] !== "string" || typeof parameters[2] !== "boolean") {
      throw new TypeError("Invalid settings navigation receipt.");
    }
    return remoteSettingsNavigation.finish(assertCurrentMainApplicationDocumentSender(event, parameters[0]), parameters[1], parameters[2]);
  });
  ipcMain.handle(DESKTOP_CHANNELS.remoteDesktopSetAppearance, (event, ...parameters: unknown[]) => {
    if (parameters.length !== 2 || typeof parameters[1] !== "boolean") throw new TypeError("Remote Desktop appearance requires one Document occurrence and one boolean.");
    assertCurrentMainApplicationDocumentSender(event, parameters[0]);
    desktopRemoteDesktopDark = parameters[1];
    refreshDesktopRemoteDesktopLocalNotices();
  });
  ipcMain.handle(DESKTOP_CHANNELS.remoteDesktopGetState, async (event, ...parameters: unknown[]) => {
    if ((parameters.length !== 1 && parameters.length !== 2)
      || parameters.length === 2 && typeof parameters[1] !== "boolean") {
      throw new TypeError("Remote Desktop state requires one Document occurrence and an optional boolean.");
    }
    assertCurrentMainApplicationDocumentSender(event, parameters[0]);
    return desktopRemoteDesktopSnapshot(parameters[1] === true);
  });
  ipcMain.handle(DESKTOP_CHANNELS.remoteDesktopConfigureWindowsSupport, async (event, ...parameters: unknown[]) => {
    if (parameters.length !== 2 || typeof parameters[1] !== "boolean") {
      throw new TypeError("Remote Desktop Windows support requires one Document occurrence and one boolean.");
    }
    assertCurrentMainApplicationDocumentSender(event, parameters[0]);
    if (desktopRemoteDesktopWindowsSetupBusy) throw new Error("REMOTE_DESKTOP_SYSTEM_SERVICE_BUSY");
    desktopRemoteDesktopWindowsSetupBusy = true;
    ++desktopRemoteDesktopWindowsSupportGeneration;
    try {
      await Promise.all([...capturedDesktopRemoteDesktopHosts].map(host => host.disconnectAndRelease()));
      assertCurrentMainApplicationDocumentSender(event, parameters[0]);
      await desktopRemoteDesktopWindowsHost.configure(parameters[1]);
      const snapshot = await desktopRemoteDesktopSnapshot(true);
      void broadcastDesktopRemoteDesktopSnapshot();
      return snapshot;
    } finally { desktopRemoteDesktopWindowsSetupBusy = false; }
  });
  ipcMain.handle(DESKTOP_CHANNELS.remoteDesktopSetEnabled, async (event, ...parameters: unknown[]) => {
    if (parameters.length !== 2 || typeof parameters[1] !== "boolean") {
      throw new TypeError("Remote Desktop enabled state requires one Document occurrence and one boolean.");
    }
    assertCurrentMainApplicationDocumentSender(event, parameters[0]);
    return setDesktopRemoteDesktopEnabled(parameters[1]);
  });
  ipcMain.handle(DESKTOP_CHANNELS.remoteDesktopDisconnect, async (event, ...parameters: unknown[]) => {
    if (parameters.length !== 1) throw new TypeError("Remote Desktop disconnect requires one Document occurrence.");
    assertCurrentMainApplicationDocumentSender(event, parameters[0]);
    desktopRemoteDesktopHost?.disconnect();
    refreshTrayContextMenu();
    const snapshot = await desktopRemoteDesktopSnapshot();
    void broadcastDesktopRemoteDesktopSnapshot();
    return snapshot;
  });
  ipcMain.handle(DESKTOP_CHANNELS.remoteDesktopGetPermissions, async (event, ...parameters: unknown[]) => {
    if (parameters.length !== 1) throw new TypeError("Remote Desktop permissions require one Document occurrence.");
    assertCurrentMainApplicationDocumentSender(event, parameters[0]);
    return readDesktopRemoteDesktopPermissions();
  });
  ipcMain.handle(DESKTOP_CHANNELS.remoteDesktopShowPermissionGuide, async (event, ...parameters: unknown[]) => {
    if (parameters.length !== 1) throw new TypeError("Remote Desktop permission guide requires one Document occurrence.");
    assertCurrentMainApplicationDocumentSender(event, parameters[0]);
    await showDesktopRemoteDesktopPermissionGuide(mainWindow);
    const permissions = await readDesktopRemoteDesktopPermissions();
    void broadcastDesktopRemoteDesktopSnapshot();
    return permissions;
  });
  ipcMain.handle(DESKTOP_CHANNELS.credentialGet, async (event, profileId: string) => {
    assertTrustedIpcSender(event);
    return readCredential(profileId);
  });
  ipcMain.handle(DESKTOP_CHANNELS.credentialSet, async (event, profileId: string, secret: string) => {
    assertTrustedIpcSender(event);
    await storeCredential(profileId, secret);
  });
  ipcMain.handle(DESKTOP_CHANNELS.credentialDelete, async (event, profileId: string) => {
    assertTrustedIpcSender(event);
    validateProfileId(profileId);
    if (managedOrchestratorConnection?.profileId === profileId) {
      desktopDeviceSshHost.close();
      desktopDevicePeerAgentLifecycle?.setConnection(undefined);
    }
    try {
      await deleteCredential(profileId);
    } catch (error) {
      reconcileDesktopDevicePeerAgentLifecycle();
      throw error;
    }
    if (managedOrchestratorConnection?.profileId === profileId) {
      managedOrchestratorRecoveryTarget = managedOrchestratorConnection;
      managedOrchestratorConnection = undefined;
      managedOrchestratorStatus = managedOrchestratorRecovery("credentialUnavailable");
      reconcileDesktopDevicePeerAgentLifecycle();
    }
  });
  ipcMain.handle(DESKTOP_CHANNELS.openExternal, async (event, value: string) => {
    assertTrustedIpcSender(event);
    await openExternalSafely(value);
  });
  ipcMain.handle(DESKTOP_CHANNELS.updateGetStatus, (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 0) throw new TypeError("Desktop update status does not accept parameters.");
    return desktopUpdateStatusForRenderer(requireDesktopUpdateService().getStatus());
  });
  ipcMain.handle(DESKTOP_CHANNELS.updateCheck, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 0) throw new TypeError("Desktop update check does not accept parameters.");
    return checkDesktopUpdateFromRenderer();
  });
  ipcMain.handle(DESKTOP_CHANNELS.updateRelaunch, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 1) throw new TypeError("Desktop update relaunch requires one policy object.");
    return requestDesktopUpdateRelaunch(parseDesktopUpdateRelaunchRequest(parameters[0]));
  });
  ipcMain.handle(DESKTOP_CHANNELS.updateStartupRelaunch, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 0) throw new TypeError("Desktop startup update relaunch does not accept parameters.");
    return requestDesktopStartupRelaunch();
  });
  ipcMain.handle(DESKTOP_CHANNELS.updateStartupRetry, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 0) throw new TypeError("Desktop startup update retry does not accept parameters.");
    if (desktopUpdateStartupPhase === undefined) return { status: "up-to-date" };
    return checkDesktopUpdateFromRenderer();
  });
  ipcMain.handle(DESKTOP_CHANNELS.updateAutoRelaunchSettingsGet, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 0) throw new TypeError("Desktop auto relaunch settings get does not accept parameters.");
    const store = requireDesktopUpdateAutoSettings();
    await store.initialize();
    return store.get();
  });
  ipcMain.handle(DESKTOP_CHANNELS.updateAutoRelaunchSettingsSet, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 1 || typeof parameters[0] !== "object" || parameters[0] === null ||
      Array.isArray(parameters[0]) || Object.keys(parameters[0]).join(",") !== "autoRelaunchOnIdle" ||
      typeof (parameters[0] as Record<string, unknown>)["autoRelaunchOnIdle"] !== "boolean") {
      throw new TypeError("Desktop auto relaunch settings require one exact boolean object.");
    }
    const result = await requireDesktopUpdateAutoSettings().setAutoRelaunchOnIdle(
      (parameters[0] as { readonly autoRelaunchOnIdle: boolean }).autoRelaunchOnIdle
    );
    broadcastDesktopUpdateSettings(applicationWindows(), DESKTOP_CHANNELS.updateAutoRelaunchSettingsChanged, result);
    void desktopUpdateAutoRelaunchPolicy?.evaluate("settings-set");
    return result;
  });
  ipcMain.handle(DESKTOP_CHANNELS.updateAutoRelaunchSettingsReset, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 0) throw new TypeError("Desktop auto relaunch settings reset does not accept parameters.");
    const result = await requireDesktopUpdateAutoSettings().reset();
    broadcastDesktopUpdateSettings(applicationWindows(), DESKTOP_CHANNELS.updateAutoRelaunchSettingsChanged, result);
    void desktopUpdateAutoRelaunchPolicy?.evaluate("settings-reset");
    return result;
  });
  ipcMain.handle(DESKTOP_CHANNELS.updateChannelSettingsGet, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 0) throw new TypeError("Desktop update channel settings get does not accept parameters.");
    const store = requireDesktopUpdateChannelSettings();
    await store.initialize();
    return store.get();
  });
  ipcMain.handle(DESKTOP_CHANNELS.updateChannelSettingsSet, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 1 || typeof parameters[0] !== "object" || parameters[0] === null ||
      Array.isArray(parameters[0]) || Object.keys(parameters[0]).join(",") !== "enableBeta" ||
      typeof (parameters[0] as Record<string, unknown>)["enableBeta"] !== "boolean") {
      throw new TypeError("Desktop beta-channel settings require one exact boolean object.");
    }
    const enableBeta = (parameters[0] as { readonly enableBeta: boolean }).enableBeta;
    if (app.isPackaged && (enableBeta ? desktopUpdateFeeds.beta : desktopUpdateFeeds.release) === undefined) {
      throw new Error("The selected Desktop update channel is not configured.");
    }
    return writeDesktopUpdateChannelSettings((store) => store.setEnableBeta(enableBeta));
  });
  ipcMain.handle(DESKTOP_CHANNELS.updateChannelSettingsReset, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 0) throw new TypeError("Desktop update channel settings reset does not accept parameters.");
    if (app.isPackaged && desktopUpdateFeeds.release === undefined) {
      throw new Error("The release Desktop update channel is not configured.");
    }
    return writeDesktopUpdateChannelSettings((store) => store.reset());
  });
  ipcMain.handle(DESKTOP_CHANNELS.updateChannelProbeBeta, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 0) throw new TypeError("Desktop beta-channel probe does not accept parameters.");
    return Object.freeze({ available: await probeDesktopBetaUpdateChannel() });
  });
  ipcMain.handle(DESKTOP_CHANNELS.updateChannelRelaunch, async (event, ...parameters: unknown[]) => {
    assertTrustedIpcSender(event);
    if (parameters.length !== 1) throw new TypeError("Desktop update channel relaunch requires one policy object.");
    const request = parseDesktopUpdateChannelRelaunchRequest(parameters[0]);
    return requestDesktopUpdateChannelRelaunch(request.allowBusy);
  });
}

function parseDesktopUpdateRelaunchRequest(value: unknown): DesktopUpdateRelaunchRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value)
    || Object.keys(value).sort().join(",") !== "allowBusy,expectedVersion") {
    throw new TypeError("Desktop update relaunch requires the displayed version and busy policy.");
  }
  const { allowBusy, expectedVersion } = value as Record<string, unknown>;
  if (typeof allowBusy !== "boolean" || typeof expectedVersion !== "string" || expectedVersion.length === 0 || expectedVersion.length > 128) {
    throw new TypeError("Desktop update relaunch requires the displayed version and busy policy.");
  }
  return { allowBusy, expectedVersion };
}

function parseDesktopUpdateChannelRelaunchRequest(value: unknown): DesktopUpdateChannelRelaunchRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value) ||
    Object.keys(value).join(",") !== "allowBusy" ||
    typeof (value as Record<string, unknown>)["allowBusy"] !== "boolean") {
    throw new TypeError("Desktop update relaunch policy must be an exact boolean object.");
  }
  return { allowBusy: (value as { readonly allowBusy: boolean }).allowBusy };
}

function requireDesktopUpdateAutoSettings(): DesktopUpdateAutoSettingsStore {
  if (desktopUpdateAutoSettings === undefined) throw new Error("Desktop update settings are not initialized.");
  return desktopUpdateAutoSettings;
}

function requireDesktopUpdateChannelSettings(): DesktopUpdateChannelSettingsStore {
  if (desktopUpdateChannelSettings === undefined) {
    throw new Error("Desktop update channel settings are not initialized.");
  }
  return desktopUpdateChannelSettings;
}

function requireDesktopKeepAwakeCoordinator(): DesktopKeepAwakeSettingsCoordinator {
  if (desktopKeepAwakeCoordinator === undefined) {
    throw new Error("Desktop keep-awake settings are not initialized.");
  }
  return desktopKeepAwakeCoordinator;
}

function requireDesktopWindowInteractionSettings(): DesktopWindowInteractionSettingsStore {
  if (desktopWindowInteractionSettings === undefined) {
    throw new Error("Desktop window-interaction settings are not initialized.");
  }
  return desktopWindowInteractionSettings;
}

function requireDesktopMainWindowCloseSettings(): DesktopMainWindowCloseSettingsStore {
  if (desktopMainWindowCloseSettings === undefined) throw new Error("Main-window close settings are not initialized.");
  return desktopMainWindowCloseSettings;
}

function requireDesktopWallpaperStore(): DesktopWallpaperStore {
  if (desktopWallpaperStore === undefined) throw new Error("Wallpaper settings are not initialized.");
  return desktopWallpaperStore;
}

async function runDiscoveryScan(): Promise<readonly DesktopDiscoveredNode[]> {
  if (activeDiscoveryScan !== undefined) return activeDiscoveryScan;
  const controller = new AbortController();
  const scan = scanLanOrchestratorNodes({ signal: controller.signal });
  activeDiscoveryAbort = controller;
  activeDiscoveryScan = scan;
  try {
    return await scan;
  } finally {
    if (activeDiscoveryScan === scan) {
      activeDiscoveryScan = undefined;
      activeDiscoveryAbort = undefined;
    }
  }
}

function beginManagedOrchestratorInitialization(
  forceProbe = false,
  controlledStopConfirmed = false
): Promise<DesktopManagedOrchestratorStatus> {
  if (quitting || desktopUpdateLifecycleDisposed) return Promise.resolve(managedOrchestratorStatus);
  if (managedOrchestratorExplicitlyLoggedOut) return Promise.resolve({ state: "disabled" });
  if (managedOrchestratorStatus.state === "disabled") return Promise.resolve(managedOrchestratorStatus);
  if (desktopUpdateStartupPhase !== undefined && !controlledStopConfirmed) {
    return Promise.resolve(managedOrchestratorStatus);
  }
  if (managedOrchestratorInitialization !== undefined) return managedOrchestratorInitialization;
  try {
    managedOrchestratorExitFence.assertInitializationAllowed();
  } catch (error) {
    return Promise.reject(error);
  }
  if (managedOrchestratorStatus.state === "ready" && !forceProbe) return Promise.resolve(managedOrchestratorStatus);
  managedOrchestratorConnection = undefined;
  managedOrchestratorStatus = { state: "starting" };
  reconcileDesktopDevicePeerAgentLifecycle();
  const attempt = initializeManagedOrchestrator(controlledStopConfirmed).then<DesktopManagedOrchestratorStatus>(() => {
    const connection = managedOrchestratorConnection;
    if (managedOrchestratorStatus.state === "retryableError" && managedOrchestratorStatus.reason === "databaseCorrupted") {
      return managedOrchestratorStatus;
    }
    if (connection === undefined) return { state: "retryableError", reason: "startFailed" };
    return { state: "ready", connection };
  }).catch((error: unknown): DesktopManagedOrchestratorStatus => {
    if (error instanceof ManagedOrchestratorInitializationError) return error.status;
    if (error instanceof ManagedOrchestratorDatabaseCorruptionError) return { state: "retryableError", reason: "databaseCorrupted" };
    if (error instanceof ManagedOrchestratorAuthorizationUnavailableError) {
      return managedOrchestratorRecovery("credentialUnavailable");
    }
    return { state: "retryableError", reason: "startFailed" };
  }).then((status) => {
    managedOrchestratorStatus = status;
    if (status.state === "ready") syncManagedExtensionHostLocale();
    reconcileDesktopDevicePeerAgentLifecycle();
    refreshTrayContextMenu();
    if (status.state !== "ready") {
      process.stderr.write(`JOKO_DESKTOP_MANAGED_ORCHESTRATOR_UNAVAILABLE ${status.state}:${"reason" in status ? status.reason : "unknown"}\n`);
    }
    return status;
  });
  managedOrchestratorInitialization = attempt;
  void attempt.finally(() => {
    if (managedOrchestratorInitialization === attempt) managedOrchestratorInitialization = undefined;
  });
  return attempt;
}

async function adoptManagedOrchestratorConnection(
  connection: DesktopManagedOrchestratorConnection
): Promise<DesktopManagedOrchestratorStatus> {
  if (managedOrchestratorInitialization !== undefined) await managedOrchestratorInitialization;
  if (managedOrchestratorStatus.state !== "recoveryRequired") {
    throw new Error("Managed Orchestrator is not awaiting an owner-authorized recovery Connection.");
  }
  if (!validManagedOrchestratorConnection(connection)) throw new Error("Managed Orchestrator recovery metadata is invalid.");
  const previous = managedOrchestratorRecoveryTarget;
  if (previous === undefined || connection.serverId !== previous.serverId) {
    throw new Error("Managed Orchestrator recovery did not match the saved service identity.");
  }
  const ownedRuntime = managedOrchestratorRuntime;
  if (ownedRuntime === undefined || !sameManagedOrchestratorConnection(ownedRuntime.connection, previous)) {
    throw new Error("Managed Orchestrator recovery requires the currently owned local runtime.");
  }
  if (!secureStorageAvailable()) throw new Error("The operating-system credential store is unavailable.");
  const hostDirectory = join(app.getPath("userData"), "managed-orchestrator-host");
  const deviceIdPath = join(hostDirectory, "device-id");
  const connectionPath = join(hostDirectory, "connection.json");
  desktopDeviceSshHost.close();
  desktopDevicePeerAgentLifecycle?.setConnection(undefined);
  const authorityIsCurrent = async (): Promise<boolean> => {
    if (managedOrchestratorStatus.state !== "recoveryRequired" || managedOrchestratorRuntime !== ownedRuntime ||
      managedOrchestratorRecoveryTarget === undefined ||
      !sameManagedOrchestratorConnection(managedOrchestratorRecoveryTarget, previous)) return false;
    const saved = await readManagedOrchestratorConnection(connectionPath);
    return saved !== undefined && sameManagedOrchestratorConnection(saved, previous);
  };
  const transition = (async (): Promise<DesktopManagedOrchestratorStatus> => {
    const verification = await verifyManagedOrchestratorAdoption({
      expectedServerId: previous.serverId,
      connection,
      readAuthKey: readCredential
    });
    if (verification !== "verified" || !await authorityIsCurrent()) {
      throw new Error(`Managed Orchestrator recovery verification failed: ${verification}.`);
    }
    const activity = await probeManagedRuntimeActivity({
      connection,
      readAuthKey: readCredential,
      isAuthorityCurrent: authorityIsCurrent
    });
    if (activity.blocksShutdown) {
      throw new Error("Managed Orchestrator recovery cannot rotate while local work is active.");
    }
    const runtime = await commitVerifiedManagedOrchestratorAdoption({
      candidate: connection,
      previousDeviceId: previous.deviceId,
      stopCurrentRuntime: async () => {
        if (!await authorityIsCurrent()) throw new Error("Managed Orchestrator recovery authority changed.");
        await ownedRuntime.stop();
        if (managedOrchestratorRuntime === ownedRuntime) managedOrchestratorRuntime = undefined;
      },
      startWithCandidateProof: (candidate) => launchManagedOrchestratorBootstrap(candidate, candidate.deviceId),
      persistDeviceId: (deviceId) => persistManagedOrchestratorDeviceId(deviceIdPath, deviceId),
      restorePreviousDeviceId: (deviceId) => persistManagedOrchestratorDeviceId(deviceIdPath, deviceId),
      restorePreviousConnection: () => writeManagedOrchestratorConnection(connectionPath, previous),
      storeCredential,
      persistConnection: (value) => writeManagedOrchestratorConnection(connectionPath, value),
      deleteCredential,
      onStaleCredentialCleanupFailure: () => {
        process.stderr.write("JOKO_DESKTOP_RECOVERY_CREDENTIAL_CLEANUP_FAILED\n");
      }
    });
    managedOrchestratorRuntime = runtime;
    managedOrchestratorRecoveryTarget = undefined;
    managedOrchestratorConnection = runtime.connection;
    managedOrchestratorStatus = { state: "ready", connection: runtime.connection };
    observeManagedOrchestratorDatabaseCorruption(runtime);
    reconcileDesktopDevicePeerAgentLifecycle();
    if (previous.profileId !== connection.profileId && previous.profileId !== runtime.connection.profileId) {
      await deleteCredential(previous.profileId).catch(() => {
        process.stderr.write("JOKO_DESKTOP_STALE_MANAGED_CREDENTIAL_CLEANUP_FAILED\n");
      });
    }
    refreshTrayContextMenu();
    return managedOrchestratorStatus;
  })();
  managedOrchestratorInitialization = transition;
  try {
    return await transition;
  } finally {
    if (managedOrchestratorInitialization === transition) managedOrchestratorInitialization = undefined;
  }
}

async function completeCurrentManagedOrchestratorLogout(): Promise<DesktopManagedOrchestratorStatus> {
  if (quitting || desktopUpdateLifecycleDisposed) {
    throw new Error("Managed Orchestrator logout cannot complete while Desktop is exiting.");
  }
  if (managedOrchestratorInitialization !== undefined) await managedOrchestratorInitialization;
  const expected = managedOrchestratorStatus.state === "ready" ? managedOrchestratorStatus.connection : undefined;
  if (expected === undefined) {
    throw new Error("Desktop has no current managed Orchestrator authority to retire.");
  }
  const connectionPath = join(app.getPath("userData"), "managed-orchestrator-host", "connection.json");
  desktopDeviceSshHost.close();
  desktopDevicePeerAgentLifecycle?.setConnection(undefined);
  const transition = (async (): Promise<DesktopManagedOrchestratorStatus> => {
    await completeVerifiedManagedOrchestratorLogout({
      verifyRevocation: () => probeManagedOrchestratorConnection({
        connection: expected,
        readAuthKey: readCredential
      }),
      completion: {
        expected,
        readSavedConnection: async () => managedOrchestratorStatus.state === "ready" &&
          sameManagedOrchestratorConnection(managedOrchestratorStatus.connection, expected)
          ? readManagedOrchestratorConnection(connectionPath)
          : undefined,
        deleteSavedConnection: () => deletePrivateFile(connectionPath),
        deleteCredential,
        onCredentialCleanupFailure: () => {
          process.stderr.write("JOKO_DESKTOP_LOGGED_OUT_CREDENTIAL_CLEANUP_FAILED\n");
        }
      }
    });
    managedOrchestratorExplicitlyLoggedOut = true;
    managedOrchestratorConnection = undefined;
    managedOrchestratorRecoveryTarget = undefined;
    managedOrchestratorStatus = { state: "disabled" };
    reconcileDesktopDevicePeerAgentLifecycle();
    refreshTrayContextMenu();
    return managedOrchestratorStatus;
  })();
  managedOrchestratorInitialization = transition;
  try {
    return await transition;
  } finally {
    if (managedOrchestratorInitialization === transition) managedOrchestratorInitialization = undefined;
    reconcileDesktopDevicePeerAgentLifecycle();
  }
}

async function initializeManagedOrchestrator(controlledStopConfirmed = false): Promise<void> {
  if (process.env["JOKO_DESKTOP_MANAGED_ORCHESTRATOR"] === "0") return;
  const hostDirectory = join(app.getPath("userData"), "managed-orchestrator-host");
  const deviceIdPath = join(hostDirectory, "device-id");
  const previous = await readManagedOrchestratorConnection(join(hostDirectory, "connection.json"));
  managedOrchestratorRecoveryTarget = previous;
  // A durable daemon must never be committed with a credential that exists
  // only in this UI process. That would make the next Desktop launch
  // deterministically lose authority while the service keeps running. The
  // isolated GitHub Actions smoke owns and stops its ephemeral runtime before
  // process exit, so it may exercise this path with the volatile store.
  if (!secureStorageAvailable() && !githubActionsPackagedSmoke) throw new ManagedOrchestratorInitializationError(
    managedOrchestratorRecovery("credentialUnavailable")
  );
  if (previous !== undefined) {
    const existing = await probeManagedOrchestratorConnection({
      connection: previous,
      readAuthKey: readCredential
    });
    if (existing === "authenticated") {
      managedOrchestratorConnection = previous;
      managedOrchestratorRecoveryTarget = undefined;
      return;
    }
    if (existing === "serviceUnavailable" && !canRespawnManagedOrchestratorAfterProbe(existing, controlledStopConfirmed)) {
      throw new ManagedOrchestratorInitializationError({
      state: "retryableError",
      reason: await isManagedOrchestratorDatabaseQuarantined(join(app.getPath("userData"), "orchestrator"))
        ? "databaseCorrupted" : "serviceUnavailable"
      });
    }
    if (existing === "identityConflict") throw new ManagedOrchestratorInitializationError(
      managedOrchestratorRecovery("identityConflict")
    );
    if (existing === "credentialUnavailable") throw new ManagedOrchestratorInitializationError(
      managedOrchestratorRecovery("credentialUnavailable")
    );
    if (existing === "credentialRejected") throw new ManagedOrchestratorInitializationError(
      managedOrchestratorRecovery("credentialRejected")
    );
  }
  const deviceId = previous?.deviceId ?? await loadOrCreateManagedOrchestratorDeviceId(deviceIdPath);
  let runtime: ManagedOrchestratorRuntime | undefined;
  let authKey: string | undefined;
  let startupPhase: "launch-runtime" | "capture-runtime-birth" | "move-authorization" | "persist-authorization"
    | "persist-connection" | "commit-bootstrap" = "launch-runtime";
  try {
    runtime = await launchManagedOrchestratorBootstrap(previous, deviceId);
    startupPhase = "capture-runtime-birth";
    writePackagedSmokeManagedRuntimeProcess(runtime);
    startupPhase = "move-authorization";
    authKey = runtime.takeAuthKey();
    startupPhase = "persist-authorization";
    await storeCredential(runtime.connection.profileId, authKey);
    try {
      startupPhase = "persist-connection";
      await writeManagedOrchestratorConnection(join(hostDirectory, "connection.json"), runtime.connection);
    } catch (error) {
      await deleteCredential(runtime.connection.profileId).catch(() => undefined);
      throw error;
    }
    startupPhase = "commit-bootstrap";
    await runtime.commit();
    managedOrchestratorConnection = runtime.connection;
    managedOrchestratorRecoveryTarget = undefined;
    managedOrchestratorRuntime = runtime;
    observeManagedOrchestratorDatabaseCorruption(runtime);
    if (previous !== undefined && previous.profileId !== runtime.connection.profileId) {
      // The new bootstrap has already revoked this Device's old active
      // connections. Remove the now-useless encrypted credential as cleanup.
      await deleteCredential(previous.profileId).catch(() => {
        process.stderr.write("JOKO_DESKTOP_STALE_MANAGED_CREDENTIAL_CLEANUP_FAILED\n");
      });
    }
  } catch (error) {
    if (packagedSmoke) {
      // Observe fixed startup phases without copying exception text, subprocess
      // output, paths or any authorization material into GUI evidence.
      const failure = error as { readonly code?: unknown; readonly status?: unknown; readonly signal?: unknown; readonly killed?: unknown } | undefined;
      const codes = ["ENOENT", "EACCES", "EPERM", "ETIMEDOUT", "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"];
      const signals = ["SIGTERM", "SIGKILL", "SIGABRT", "SIGSEGV"];
      process.stderr.write(`JOKO_DESKTOP_MANAGED_SMOKE_FAILURE ${JSON.stringify({ phase: startupPhase,
        code: typeof failure?.code === "string" && codes.includes(failure.code) ? failure.code : null,
        exitCode: typeof failure?.status === "number" && Number.isSafeInteger(failure.status) ? failure.status : null,
        signal: typeof failure?.signal === "string" && signals.includes(failure.signal) ? failure.signal : null,
        killed: failure?.killed === true })}\n`);
    }
    managedOrchestratorConnection = undefined;
    if (runtime !== undefined) await runtime.stop().catch(() => undefined);
    throw error;
  } finally {
    authKey = undefined;
  }
}

function observeManagedOrchestratorDatabaseCorruption(runtime: ManagedOrchestratorRuntime): void {
  void runtime.whenExited?.then((code) => {
    if (code !== DESKTOP_OPERATIONAL_DATABASE_CORRUPTED_EXIT || runtime !== managedOrchestratorRuntime
      || quitting || managedOrchestratorExplicitlyLoggedOut) return;
    managedOrchestratorRuntime = undefined;
    managedOrchestratorConnection = undefined;
    managedOrchestratorRecoveryTarget = runtime.connection;
    managedOrchestratorStatus = { state: "retryableError", reason: "databaseCorrupted" };
    reconcileDesktopDevicePeerAgentLifecycle();
    refreshTrayContextMenu();
    for (const window of applicationWindows()) {
      const contents = getLiveWebContents(window);
      if (contents === null || !isTrustedApplicationContents(contents)) continue;
      try { contents.send(DESKTOP_CHANNELS.managedOrchestratorDatabaseCorrupted); } catch { /* A retiring observer can read the new status on reopen. */ }
    }
  });
}

function writePackagedSmokeManagedRuntimeProcess(runtime: ManagedOrchestratorRuntime): void {
  if (!packagedSmoke || packagedSmokeResultPath === undefined) return;
  const processId = runtime.processId;
  if (processId === undefined || !Number.isSafeInteger(processId) || processId < 1 || processId > 0xffff_ffff) {
    throw new Error("Packaged smoke managed Orchestrator has no valid runtime process ID.");
  }
  const processIdentity = capturePackagedSmokeProcessBirthIdentitySync(processId);
  if (processIdentity === undefined) {
    throw new Error("Packaged smoke managed Orchestrator birth identity could not be captured.");
  }
  writeFileSync(
    `${packagedSmokeResultPath}.managed-process.json`,
    `${JSON.stringify({
      version: 1,
      pid: processId,
      processIdentity,
      serverId: runtime.connection.serverId
    })}\n`,
    { encoding: "utf8", mode: 0o600, flag: "wx" }
  );
}

async function launchManagedOrchestratorBootstrap(
  previous: DesktopManagedOrchestratorConnection | undefined,
  deviceId: string
): Promise<ManagedOrchestratorRuntime> {
  const ports = await selectManagedOrchestratorPorts();
  const outboundProxySnapshotEnvironment = await managedOrchestratorOutboundProxySnapshotEnvironment(
    process.env,
    (upstreamUrl) => session.defaultSession.resolveProxy(upstreamUrl)
  );
  return startManagedOrchestratorWithAuthorizationFence({
    previous,
    readAuthKey: readCredential,
    start: (previousConnection) => startManagedOrchestrator({
      expectedEndpointPublicKey: previous?.endpointPublicKey,
      orchestratorEntryPath: resolveManagedOrchestratorEntry(sourceDirectory, {
        packaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
        developmentWorkspace: !app.isPackaged
      }),
      ...(!app.isPackaged
        ? { nodeImportPath: fileURLToPath(import.meta.resolve("tsx")) }
        : {}),
      resourcesDirectory: app.isPackaged
        ? process.resourcesPath
        : resolve(sourceDirectory, "..", "resources"),
      dataDirectory: join(app.getPath("userData"), "orchestrator"),
      workspaceRoot: prepareDesktopManagedWorkspaceDirectory({
        packagedSmoke: packagedSmokeRequested,
        userDataDirectory: app.getPath("userData"),
        documentsDirectory: app.getPath("documents")
      }),
      deviceId,
      defaultDeviceName: hostname().trim() || "Unknown Device",
      appVersion: app.getVersion(),
      platform: process.platform,
      publicPort: ports.publicPort,
      internalPort: ports.internalPort,
      environment: { ...process.env, ...outboundProxySnapshotEnvironment,
        ...(process.platform !== "win32" ? {} : { JOKO_PERSONAL_DEVELOPMENT_COMMAND_HOST: app.isPackaged
          ? join(process.resourcesPath, "orchestrator-runtime", "node_modules", "@joko", "personal-development", "dist", "native-command-host", "joko-command-host.exe")
          : resolve(sourceDirectory, "..", "..", "..", "packages", "personal-development", "dist", "native-command-host", "joko-command-host.exe") }),
        JOKO_DOCUMENT_PDF_ELECTRON_EXECUTABLE: process.execPath,
        ...(!app.isPackaged ? { JOKO_DOCUMENT_PDF_ELECTRON_APP: resolve(sourceDirectory, "..") } : {}) },
      // The Desktop process remains alive while its window is in the tray,
      // and owns the managed service lease until explicit complete exit.
      ephemeral: true,
      computerDriverMaintenance: app.isPackaged && !packagedSmokeRequested,
      ...(previousConnection === undefined ? {} : { previousConnection })
    })
  });
}

type ManagedOrchestratorFailureStatus = Extract<DesktopManagedOrchestratorStatus, {
  readonly state: "retryableError" | "recoveryRequired";
}>;

class ManagedOrchestratorInitializationError extends Error {
  constructor(readonly status: ManagedOrchestratorFailureStatus) {
    super(`Managed local Orchestrator initialization requires ${status.state}.`);
    this.name = "ManagedOrchestratorInitializationError";
  }
}

function managedOrchestratorRecovery(
  reason: DesktopManagedOrchestratorRecoveryReason
): Extract<DesktopManagedOrchestratorStatus, { readonly state: "recoveryRequired" }> {
  return { state: "recoveryRequired", reason };
}

async function readCredential(profileId: string, timing?: { calls: number; synchronousMs: number }): Promise<string | undefined> {
  validateProfileId(profileId);
  const volatile = volatileCredentials.get(profileId);
  if (volatile !== undefined) return volatile;
  if (!secureStorageAvailable()) return undefined;
  return credentialDecryptCache.readRecord(
    profileId,
    credentialPath(profileId),
    readPrivateFile,
    ciphertext => {
      if (!timing) return safeStorage.decryptString(ciphertext);
      const start = performance.now();
      const plaintext = safeStorage.decryptString(ciphertext);
      timing.synchronousMs += performance.now() - start;
      timing.calls++;
      return plaintext;
    }
  );
}

async function storeEncryptedCredential(profileId: string, secret: string): Promise<void> {
  const encrypted = safeStorage.encryptString(secret);
  try {
    await credentialDecryptCache.writeRecord(
      profileId,
      credentialPath(profileId),
      encrypted,
      readPrivateFile,
      atomicWritePrivateFile
    );
    notifyCredentialChange(profileId);
  } finally {
    encrypted.fill(0);
  }
}

async function storeCredential(profileId: string, secret: string): Promise<void> {
  validateProfileId(profileId);
  validateCredentialSecret(secret);
  if (!secureStorageAvailable()) {
    if (profileId === 'device-authorization-request-v1' || profileId === 'device-transport-request-v1' || profileId.startsWith('entries_')) throw new Error('Device approval and backup entrances require persistent protected credential storage.');
    volatileCredentials.set(profileId, secret);
    credentialDecryptCache.evictRecord(profileId);
    notifyCredentialChange(profileId);
    return;
  }
  if (volatileCredentials.delete(profileId)) notifyCredentialChange(profileId);
  await storeEncryptedCredential(profileId, secret);
}

async function deleteCredential(profileId: string): Promise<void> {
  validateProfileId(profileId);
  if (volatileCredentials.delete(profileId)) notifyCredentialChange(profileId);
  await credentialDecryptCache.deleteRecord(
    profileId,
    credentialPath(profileId),
    readPrivateFile,
    deletePrivateFile
  );
  notifyCredentialChange(profileId);
}

async function readManagedOrchestratorConnection(path: string): Promise<DesktopManagedOrchestratorConnection | undefined> {
  const state = await readManagedOrchestratorConnectionState(path);
  return state.kind === "connection" ? state.connection : undefined;
}

type ManagedOrchestratorConnectionFileState =
  | { readonly kind: "missing" }
  | { readonly kind: "invalid" }
  | { readonly kind: "connection"; readonly connection: DesktopManagedOrchestratorConnection };

async function readManagedOrchestratorConnectionState(path: string): Promise<ManagedOrchestratorConnectionFileState> {
  const bytes = await readPrivateFile(path);
  if (bytes === undefined) return { kind: "missing" };
  try {
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return validManagedOrchestratorConnection(parsed)
      ? { kind: "connection", connection: parsed }
      : { kind: "invalid" };
  } catch {
    return { kind: "invalid" };
  } finally {
    bytes.fill(0);
  }
}

async function writeManagedOrchestratorConnection(path: string, connection: DesktopManagedOrchestratorConnection): Promise<void> {
  if (!validManagedOrchestratorConnection(connection)) throw new Error("Managed Orchestrator metadata is invalid.");
  const bytes = Buffer.from(`${JSON.stringify(connection)}\n`, "utf8");
  try {
    await atomicWritePrivateFile(path, bytes);
  } finally {
    bytes.fill(0);
  }
}

function validManagedOrchestratorConnection(value: unknown): value is DesktopManagedOrchestratorConnection {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).filter(key => key !== "endpointPublicKey").sort().join(",") !== "deviceId,name,origin,profileId,serverId") return false;
  if (record["endpointPublicKey"] !== undefined && (typeof record["endpointPublicKey"] !== "string" || !/^ed25519:[a-f0-9]{64}$/u.test(record["endpointPublicKey"]))) return false;
  try {
    if (typeof record["profileId"] !== "string") return false;
    validateProfileId(record["profileId"]);
    if (typeof record["deviceId"] !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(record["deviceId"])) return false;
    if (typeof record["serverId"] !== "string" || !/^[a-z0-9][a-z0-9._:-]{0,127}$/iu.test(record["serverId"])) return false;
    if (typeof record["name"] !== "string" || record["name"].trim() !== record["name"] ||
      record["name"].length < 1 || record["name"].length > 128) return false;
    if (typeof record["origin"] !== "string") return false;
    const origin = new URL(record["origin"]);
    const hostname = origin.hostname.toLowerCase().replace(/^\[|\]$/gu, "");
    if (origin.protocol !== "http:" || record["origin"] !== origin.origin ||
      !(hostname === "localhost" || hostname === "::1" || hostname.startsWith("127."))) return false;
    return true;
  } catch {
    return false;
  }
}

function credentialDirectory(): string {
  return join(app.getPath("userData"), "credentials");
}

function credentialPath(profileId: string): string {
  return join(credentialDirectory(), `${profileId}.bin`);
}

function secureStorageAvailable(): boolean {
  const selectedBackend = process.platform === "linux" ? safeStorage.getSelectedStorageBackend() : undefined;
  return isSecureStorageBackend(process.platform, safeStorage.isEncryptionAvailable(), selectedBackend);
}

async function openExternalSafely(value: string): Promise<void> {
  await shell.openExternal(canonicalExternalUrl(value));
}

function initializeNativeGamepad(): void {
  if (nativeGamepadRuntime !== undefined) return;
  nativeGamepadRuntime = createNativeGamepadRuntime<NativeGamepadClientOwner>({
    platform: process.platform,
    architecture: process.arch,
    directory: resolveNativeGamepadDirectory({
      packaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      sourceDirectory
    }),
    onSnapshot: broadcastNativeGamepadSnapshot
  });
}

function getNativeFrontmostHelper() {
  return nativeFrontmostHelper ??= loadNativeSystemFrontmostInput({
    directory: app.isPackaged
      ? resolve(process.resourcesPath, "native-system-frontmost-input")
      : resolve(sourceDirectory, "native-system-frontmost-input"),
    platform: process.platform,
    architecture: process.arch
  });
}

function getDesktopSystemFrontmostInput(): ReturnType<typeof createPlatformSystemFrontmostInput> {
  if (desktopSystemFrontmostInput?.status === "available") return desktopSystemFrontmostInput;
  const nativeHelper = getNativeFrontmostHelper();
  desktopSystemFrontmostInput = createPlatformSystemFrontmostInput({
    platform: process.platform,
    linuxSession: {
      sessionType: process.env.XDG_SESSION_TYPE,
      waylandDisplay: process.env.WAYLAND_DISPLAY
    },
    ...(nativeHelper === undefined ? {} : process.platform === "win32"
      ? { windowsHelper: nativeHelper }
      : process.platform === "darwin" ? { macHelper: nativeHelper }
      : process.platform === "linux" ? { linuxHelper: nativeHelper } : {})
  });
  return desktopSystemFrontmostInput;
}

async function initializeDedicatedHardwareInput(): Promise<void> {
  if (!dedicatedHardwarePowerLifecycleInstalled) {
    dedicatedHardwarePowerLifecycleInstalled = true;
    powerMonitor.on("suspend", () => suspendDedicatedHardwareInput("sleep"));
    powerMonitor.on("lock-screen", () => suspendDedicatedHardwareInput("lock"));
    powerMonitor.on("resume", () => { dedicatedHardwareInputSuspensions.delete("sleep"); });
    powerMonitor.on("unlock-screen", () => {
      dedicatedHardwareInputSuspensions.delete("lock");
      dedicatedHardwarePermissionRecovery.screenUnlocked();
    });
  }
  dedicatedHardwareTaskFocusFence.clear();
  dedicatedHardwareSystemVoiceController?.retire();
  dedicatedHardwareSystemVoiceController = undefined;
  const systemFrontmost = getDesktopSystemFrontmostInput();
  if (packagedSmoke && (process.platform === "win32" || process.platform === "darwin" || process.platform === "linux")) {
    if (systemFrontmost.status !== "available") throw new Error("Native foreground sampler was not admitted by Main.");
    process.stdout.write("JOKO_DESKTOP_FRONTMOST_INPUT_READY\n");
  }
  const systemInput = systemFrontmost.status === "available"
    ? new SystemFrontmostInputController(systemFrontmost.runner, { wheelNotch: systemFrontmost.wheelNotch })
    : undefined;
  const systemVoice = systemFrontmost.status === "available"
    ? new SystemFrontmostVoiceController(systemFrontmost.runner, {
      snapshot: () => globalVoiceInputLease.snapshot(),
      press: () => {
        const pressed = pressGlobalVoiceInput("hardware");
        if (pressed.accepted) globalVoiceHardwarePressLease = pressed.lease;
        return pressed;
      },
      release: (lease, kind) => {
        if (globalVoiceHardwarePressLease?.activation === lease.activation
          && globalVoiceHardwarePressLease.recordingGeneration === lease.recordingGeneration) {
          globalVoiceHardwarePressLease = undefined;
        }
        return globalVoiceInputLease.release(lease, kind);
      },
      cancelHardware: () => {
        const lease = globalVoiceHardwarePressLease;
        globalVoiceHardwarePressLease = undefined;
        return lease !== undefined
          ? globalVoiceInputLease.release(lease, "cancel")
          : globalVoiceInputLease.cancelSource("hardware");
      }
    })
    : undefined;
  dedicatedHardwareSystemVoiceController = systemVoice;
  const router = new DedicatedHardwareActionRouter<BrowserWindow>({
    getFocusedWindow: () => BrowserWindow.getFocusedWindow(),
    getPrimaryWindow: () => mainWindow ?? null,
    isJokoActionWindow: isDedicatedHardwareActionWindow,
    isWindowReady: isDedicatedHardwareActionWindowReady,
    getSystemFrontmostCapabilities: () => ({
      voice: systemVoice !== undefined && isDedicatedHardwareGlobalVoiceReady() ? "available" : "unsupported",
      return: systemInput === undefined ? "unsupported" : "available",
      scroll: systemInput === undefined ? "unsupported" : "available"
    })
  });
  const actions = createDedicatedHardwareMainActionRuntime({
    router,
    sendWindow: (window, event) => {
      const taskPress = event.kind === "button" && event.phase === "press" && event.action.kind === "task";
      if (!isDedicatedHardwareActionWindowReady(window)) {
        if (taskPress) dedicatedHardwareTaskFocusFence.clear();
        return false;
      }
      if (taskPress && event.action.focusWindow && window !== mainWindow) {
        dedicatedHardwareTaskFocusFence.clear();
        return false;
      }
      installDedicatedHardwareWindowLifecycle(window);
      return sendDedicatedHardwareActionDelivery({
        fence: dedicatedHardwareTaskFocusFence,
        owner: window.webContents,
        event,
        send: (delivery) => window.webContents.send(DESKTOP_CHANNELS.dedicatedHardwareAction, delivery)
      });
    },
    ...(systemInput === undefined ? {} : { systemInput }),
    systemVoice: systemVoice ?? { handle: () => false, cancel: () => undefined }
  });
  const input = createDedicatedHardwareInputController({
    emitAction: (_model, event) => {
      if (!actions.handle(_model, event)) throw new Error("Dedicated hardware action was not admitted.");
    }
  });
  const store = createDedicatedHardwareSettingsStore({
    directory: join(app.getPath("userData"), "hardware-input")
  });
  const host = createDedicatedHardwareHostClient({
    factory: createElectronDedicatedHardwareUtilityFactory({
      entryPath: resolve(sourceDirectory, "dedicated-hardware", "utility-entry.js")
    }),
    resolveSdkIdentity: () => resolveDedicatedHardwareRuntime({
      stagingDirectory: dedicatedHardwareSdkStagingDirectory(process.resourcesPath),
      nativeDirectory: app.isPackaged ? join(process.resourcesPath, "native-hardware") : join(sourceDirectory, "native-hardware")
    }),
    keymapBackupDirectory: join(app.getPath("userData"), "hardware-input", "private-keymap")
  });
  const controller = createDedicatedHardwareMainController<DedicatedHardwareControllerOwner>({
    store,
    host,
    input,
    isInputSuspended: (): boolean => dedicatedHardwareController !== controller || dedicatedHardwareInputSuspensions.size > 0,
    cancelRoutedActions: actions.cancelModel,
    onStateChanged: (state) => {
      dedicatedHardwareTaskFocusFence.clear();
      broadcastDedicatedHardwareState(state);
    },
    onPreviewInput: (owner, previewInput) => {
      const contents = owner.contents;
      if ("previewOccurrence" in owner && dedicatedHardwareWindowLifecycles.get(contents)?.currentPreviewOwner() !== owner) return;
      const window = dedicatedHardwareWindowForContents(contents);
      if (window === undefined || !isDedicatedHardwareActionWindowReady(window)) return;
      contents.send(DESKTOP_CHANNELS.dedicatedHardwarePreviewInput, previewInput);
    }
  });
  dedicatedHardwareActions = actions;
  try {
    const state = await controller.initialize();
    dedicatedHardwareController = controller;
    if (mainWindow !== undefined) refreshDedicatedHardwarePrimaryVisibility(mainWindow);
    broadcastDedicatedHardwareState(state);
  } catch (error) {
    dedicatedHardwareTaskFocusFence.clear();
    dedicatedHardwareController = undefined;
    dedicatedHardwareActions = undefined;
    if (dedicatedHardwareSystemVoiceController === systemVoice) {
      systemVoice?.retire();
      dedicatedHardwareSystemVoiceController = undefined;
    }
    actions.cancelAll("host-crashed");
    await controller.dispose().catch(() => undefined);
    process.stderr.write(`JOKO_DEDICATED_HARDWARE_INIT_FAILED ${safeSmokeError(error)}\n`);
  }
}

async function stopDedicatedHardwareForQuitHandoff(): Promise<void> {
  dedicatedHardwareTaskFocusFence.clear();
  dedicatedHardwareActions?.cancelAll("suspended");
  dedicatedHardwareActions = undefined;
  dedicatedHardwareSystemVoiceController?.retire();
  dedicatedHardwareSystemVoiceController = undefined;
  const controller = dedicatedHardwareController;
  dedicatedHardwareController = undefined;
  await controller?.dispose();
}

async function stopNativeGamepadForQuitHandoff(): Promise<void> {
  await nativeGamepadRuntime?.stop();
}

function recoverNativeGamepadAfterQuitFailure(): void {
  nativeGamepadRuntime?.recover();
}

async function recoverDedicatedHardwareAfterQuitFailure(): Promise<void> {
  if (quitting || dedicatedHardwareController !== undefined) return;
  await initializeDedicatedHardwareInput();
}

function suspendDedicatedHardwareInput(reason: "sleep" | "lock"): void {
  const alreadySuspended = dedicatedHardwareInputSuspensions.size > 0;
  dedicatedHardwareInputSuspensions.add(reason);
  if (alreadySuspended) return;
  dedicatedHardwareTaskFocusFence.clear();
  dedicatedHardwareController?.cancelPhysicalInput();
  dedicatedHardwareActions?.cancelAll("suspended");
}

function retireDedicatedHardwareSystemVoice(): void {
  dedicatedHardwareSystemVoiceController?.retire();
  dedicatedHardwareActions?.retireSystemVoice();
}

function retireDedicatedHardwareCatalogOwner(contents: WebContents, documentOccurrence: string): void {
  const owner = dedicatedHardwareCatalogOwner;
  if (owner === undefined || owner.contents !== contents || owner.documentOccurrence !== documentOccurrence) return;
  dedicatedHardwareController?.retireOwner(owner);
  dedicatedHardwareCatalogOwner = undefined;
  dedicatedHardwarePrimaryVisible = false;
}

function refreshDedicatedHardwarePrimaryVisibility(window: BrowserWindow, reveal = false): void {
  const owner = dedicatedHardwareCatalogOwner;
  if (window !== mainWindow || window.isDestroyed() || owner === undefined || owner.contents.isDestroyed() ||
      mainWindowContentsByWindow.get(window) !== owner.contents ||
      !mainWindowDocuments.isCurrent(owner.contents, owner.documentOccurrence)) return;
  const visible = window.isVisible() && !window.isMinimized();
  dedicatedHardwareController?.setPrimaryWindowVisible(owner, visible);
  if (reveal && visible && !dedicatedHardwarePrimaryVisible) {
    dedicatedHardwareController?.playWindowReveal(owner);
  }
  dedicatedHardwarePrimaryVisible = visible;
}

function requireDedicatedHardwareController(): DedicatedHardwareMainController<DedicatedHardwareControllerOwner> {
  if (dedicatedHardwareController === undefined) {
    throw new Error("Dedicated hardware input is unavailable.");
  }
  return dedicatedHardwareController;
}

function requireNativeGamepadRuntime(): NativeGamepadRuntime<NativeGamepadClientOwner> {
  if (nativeGamepadRuntime === undefined) throw new Error("Native gamepad runtime is unavailable.");
  return nativeGamepadRuntime;
}

function broadcastNativeGamepadSnapshot(snapshot: DesktopNativeGamepadSnapshot): void {
  const runtime = nativeGamepadRuntime;
  if (runtime === undefined) return;
  for (const client of runtime.clients()) {
    const { endpoint: contents, occurrence } = client;
    if (contents.isDestroyed() || !nativeGamepadDocuments.isCurrent(contents, occurrence)) continue;
    const window = dedicatedHardwareWindowForContents(contents);
    if (window === undefined || !isDedicatedHardwareActionWindowReady(window)) continue;
    try { contents.send(DESKTOP_CHANNELS.nativeGamepadSnapshot, snapshot); } catch { /* Best effort. */ }
  }
}

function installNativeGamepadWindowLifecycle(contents: WebContents): void {
  if (nativeGamepadWindowLifecycles.has(contents)) return;
  let retired = false;
  const onProcessGone = (): void => retire();
  const onDestroyed = (): void => retire();
  const retire = (): void => {
    if (retired) return;
    retired = true;
    contents.removeListener("render-process-gone", onProcessGone);
    contents.removeListener("destroyed", onDestroyed);
    if (nativeGamepadWindowLifecycles.get(contents)?.retire === retire) {
      nativeGamepadWindowLifecycles.delete(contents);
    }
    nativeGamepadDocuments.retire(contents);
  };
  nativeGamepadWindowLifecycles.set(contents, { retire });
  contents.once("render-process-gone", onProcessGone);
  contents.once("destroyed", onDestroyed);
}

function captureNativeGamepadDocumentForSender(
  event: Pick<IpcMainInvokeEvent, "sender" | "senderFrame">,
  claim: string
): string | undefined {
  const window = nativeGamepadApplicationWindowForContents(event.sender);
  if (window === undefined) return undefined;
  if (!isTrustedDesktopIpcSender(event)) {
    nativeGamepadDocuments.retire(event.sender);
    return undefined;
  }
  installNativeGamepadWindowLifecycle(event.sender);
  return nativeGamepadDocuments.capture(event.sender, claim).current.occurrence;
}

function assertNativeGamepadSender(
  event: IpcMainInvokeEvent,
  occurrence: unknown
): NativeGamepadClientOwner {
  assertTrustedIpcSender(event);
  const owner = dedicatedHardwareWindowForContents(event.sender);
  if (owner === undefined) {
    throw new Error("Native gamepad IPC is restricted to an exact Joko application window.");
  }
  return nativeGamepadDocuments.requireCurrent(event.sender, occurrence);
}

function broadcastDedicatedHardwareState(state: DedicatedHardwareProjectedState): void {
  for (const window of dedicatedHardwareActionWindows()) {
    if (!isDedicatedHardwareActionWindowReady(window)) continue;
    try { getLiveWebContents(window)?.send(DESKTOP_CHANNELS.dedicatedHardwareStateChanged, state); } catch { /* Best effort. */ }
  }
}

function dedicatedHardwareActionWindows(): readonly BrowserWindow[] {
  const windows: BrowserWindow[] = [];
  if (mainWindow !== undefined && !mainWindow.isDestroyed()) windows.push(mainWindow);
  for (const window of sessionWindows.values()) {
    if (!window.isDestroyed() && !windows.includes(window)) windows.push(window);
  }
  return windows;
}

function dedicatedHardwareWindowForContents(contents: WebContents): BrowserWindow | undefined {
  const owner = BrowserWindow.fromWebContents(contents);
  if (owner === null || owner.isDestroyed() || owner.webContents !== contents) return undefined;
  if (owner === mainWindow) {
    return isAllowedMainFrameNavigation(contents.getURL(), navigationPolicy) ? owner : undefined;
  }
  const sessionOwner = sessionWindows.ownerForContents(contents);
  return sessionOwner !== undefined
    && ownedSessionWindowForContents(contents) === owner
    && isAllowedSessionWindowNavigation(contents.getURL(), sessionOwner.sessionId, navigationPolicy)
    ? owner
    : undefined;
}

function nativeGamepadApplicationWindowForContents(contents: WebContents): BrowserWindow | undefined {
  const owner = BrowserWindow.fromWebContents(contents);
  if (owner === null || owner.isDestroyed() || owner.webContents !== contents) return undefined;
  if (owner === mainWindow) return owner;
  return ownedSessionWindowForContents(contents);
}

function isDedicatedHardwareActionWindow(window: BrowserWindow): boolean {
  const contents = getLiveWebContents(window);
  return contents !== null && dedicatedHardwareWindowForContents(contents) === window;
}

function isDedicatedHardwareActionWindowReady(window: BrowserWindow): boolean {
  if (!isDedicatedHardwareActionWindow(window)) return false;
  const contents = getLiveWebContents(window);
  return contents !== null && !contents.isCrashed() && !contents.isLoadingMainFrame();
}

function isDedicatedHardwareGlobalVoiceReady(): boolean {
  const window = mainWindow;
  return window !== undefined && isDedicatedHardwareActionWindowReady(window);
}

function installDedicatedHardwareWindowLifecycle(window: BrowserWindow): void {
  const contents = window.webContents;
  if (dedicatedHardwareWindowLifecycles.has(contents)) return;
  let destroyed = false;
  let previewOwner: DedicatedHardwarePreviewOwner = Object.freeze({ contents, previewOccurrence: randomUUID() });
  const retireDocument = (permanent: boolean): void => {
    if (destroyed) return;
    const previousOwner = previewOwner;
    if (permanent) {
      destroyed = true;
      contents.removeListener("did-start-navigation", onNavigation);
      contents.removeListener("render-process-gone", onProcessGone);
      contents.removeListener("destroyed", onDestroyed);
      if (dedicatedHardwareWindowLifecycles.get(contents)?.retire === retire) {
        dedicatedHardwareWindowLifecycles.delete(contents);
      }
    } else {
      previewOwner = Object.freeze({ contents, previewOccurrence: randomUUID() });
    }
    dedicatedHardwareController?.retireOwner(previousOwner);
    dedicatedHardwareActions?.retireWindow(window);
    dedicatedHardwareTaskFocusFence.retireOwner(contents);
  };
  const onNavigation = (_event: unknown, _url: string, isInPlace: boolean, isMainFrame: boolean): void => {
    if (isMainFrame && !isInPlace) retireDocument(false);
  };
  const onProcessGone = (): void => retireDocument(false);
  const onDestroyed = (): void => retireDocument(true);
  const retire = (): void => retireDocument(true);
  dedicatedHardwareWindowLifecycles.set(contents, { retire, currentPreviewOwner: () => previewOwner });
  contents.on("did-start-navigation", onNavigation);
  contents.on("render-process-gone", onProcessGone);
  contents.once("destroyed", onDestroyed);
}

function assertDedicatedHardwareSender(
  event: IpcMainInvokeEvent,
  options: { readonly focused?: boolean; readonly mainOnly?: boolean } = {}
): BrowserWindow {
  assertTrustedIpcSender(event);
  const owner = dedicatedHardwareWindowForContents(event.sender);
  if (owner === undefined || (options.mainOnly === true && owner !== mainWindow)) {
    throw new Error("Dedicated hardware IPC is restricted to an exact Joko application window.");
  }
  if (options.focused === true && !owner.isFocused()) {
    throw new Error("Dedicated hardware user gestures require a focused Joko application window.");
  }
  installDedicatedHardwareWindowLifecycle(owner);
  return owner;
}

function parseDedicatedHardwareModelRequest(value: unknown): DedicatedHardwareModelId {
  if (!dedicatedHardwareExactRecord(value, ["model"]) || !isDedicatedHardwareModelId(value.model)) {
    throw new TypeError("Dedicated hardware model request is invalid.");
  }
  return value.model;
}

function parseDedicatedHardwareSettingsRequest(value: unknown): {
  readonly model: DedicatedHardwareModelId;
  readonly settings: DedicatedHardwareSettings;
} {
  if (!dedicatedHardwareExactRecord(value, ["model", "settings"]) || !isDedicatedHardwareModelId(value.model)) {
    throw new TypeError("Dedicated hardware settings request is invalid.");
  }
  const settings = parseDedicatedHardwareSettings(value.settings);
  if (settings === undefined) throw new TypeError("Dedicated hardware settings request is invalid.");
  return { model: value.model, settings };
}

function parseDedicatedHardwareKeymapRecoveryRequest(value: unknown): "creator-micro-2" {
  if (!dedicatedHardwareExactRecord(value, ["model"]) || value.model !== "creator-micro-2") {
    throw new TypeError("Dedicated hardware keymap recovery request is invalid.");
  }
  return value.model;
}

function parseDedicatedHardwareResetRequest(value: unknown): {
  readonly model: DedicatedHardwareModelId;
  readonly scope: "layout" | "all";
} {
  if (!dedicatedHardwareExactRecord(value, ["model", "scope"]) || !isDedicatedHardwareModelId(value.model)
    || (value.scope !== "layout" && value.scope !== "all")) {
    throw new TypeError("Dedicated hardware reset request is invalid.");
  }
  return { model: value.model, scope: value.scope };
}

function parseDedicatedHardwarePreviewRequest(value: unknown): {
  readonly model: DedicatedHardwareModelId;
  readonly enabled: boolean;
} {
  if (!dedicatedHardwareExactRecord(value, ["model", "enabled"]) || !isDedicatedHardwareModelId(value.model)
    || typeof value.enabled !== "boolean") {
    throw new TypeError("Dedicated hardware preview request is invalid.");
  }
  return { model: value.model, enabled: value.enabled };
}

function dedicatedHardwareExactRecord(
  value: unknown,
  keys: readonly string[]
): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}


function isTrustedDesktopIpcSender(event: Pick<IpcMainInvokeEvent, "sender" | "senderFrame">): boolean {
  const owner = BrowserWindow.fromWebContents(event.sender);
  const senderFrame = event.senderFrame;
  const expectedWindow = trustedApplicationWindowForContents(event.sender);
  return isTrustedIpcSenderIdentity({
    owner,
    expectedWindow,
    sender: event.sender,
    ownerContents: owner?.webContents,
    senderFrame,
    mainFrame: event.sender.mainFrame,
    frameUrl: senderFrame?.url
  }, navigationPolicy);
}

function assertTrustedIpcSender(event: Pick<IpcMainInvokeEvent, "sender" | "senderFrame">): void {
  if (!isTrustedDesktopIpcSender(event)) {
    throw new Error("Desktop IPC request did not originate from the trusted Joko application frame.");
  }
}

function assertTrustedWindowMetadataSender(event: Pick<IpcMainInvokeEvent, "sender" | "senderFrame">): void {
  const contents = event.sender, frame = event.senderFrame, owner = sessionWindows.ownerForContents(contents);
  if (frame && owner && ownedSessionWindowForContents(contents) && frame === contents.mainFrame && frame === sessionMetadataFrames.get(contents)
    && isAllowedSessionWindowMetadata(frame.url, owner, navigationPolicy) && isAllowedSessionWindowMetadata(contents.getURL(), owner, navigationPolicy)) return;
  assertTrustedIpcSender(event);
}

function currentMainWindowDocumentOccurrence(): string | undefined {
  const window = mainWindow;
  return window === undefined || window.isDestroyed()
    ? undefined
    : mainWindowDocuments.currentFor(window.webContents);
}

function captureMainApplicationDocumentOccurrenceForSender(
  event: IpcMainEvent,
  claim: string
): string | undefined {
  const window = mainWindow;
  if (window === undefined || window.isDestroyed() || event.sender !== window.webContents) return undefined;
  if (!isTrustedDesktopIpcSender(event)) {
    retireMainWindowDocument(window, event.sender);
    releaseDesktopAttentionSource(event.sender.id);
    return undefined;
  }
  return captureMainWindowDocument(event.sender, claim);
}

function assertCurrentMainApplicationDocumentSender(
  event: Pick<IpcMainInvokeEvent, "sender" | "senderFrame">,
  capturedOccurrence: unknown
): string {
  assertTrustedIpcSender(event);
  const documentOccurrence = mainWindowDocuments.currentFor(event.sender);
  if (event.sender !== mainWindow?.webContents || documentOccurrence === undefined) {
    throw new Error("Desktop IPC is restricted to the current owner application document.");
  }
  return requireCurrentDesktopMainDocumentOccurrence(capturedOccurrence, documentOccurrence);
}

function describeDesktopRuntimeRenderer(pid: number): string | null {
  for (const window of BrowserWindow.getAllWindows().sort((left, right) => left.id - right.id)) {
    const contents = getLiveWebContents(window);
    if (contents === null) continue;
    try {
      if (contents.getOSProcessId() === pid) return window.getTitle();
    } catch {
      // A renderer may retire between enumeration and process lookup.
    }
  }
  return null;
}

function assertRuntimeProcessDiagnosticsSender(event: IpcMainInvokeEvent): void {
  if (runtimeProcessMonitorWindowForEvent(event) === undefined) {
    throw new Error("Runtime diagnostics IPC did not originate from the bound monitor document.");
  }
}

function assertTrustedWindowControlSender(event: IpcMainInvokeEvent): BrowserWindow {
  const monitor = runtimeProcessMonitorWindowForEvent(event);
  if (monitor !== undefined) return monitor;
  assertTrustedIpcSender(event);
  const window = trustedApplicationWindowForContents(event.sender);
  if (window === undefined) throw new Error("Desktop window control has no trusted application window.");
  return window;
}

function runtimeProcessMonitorWindowForEvent(event: IpcMainInvokeEvent): BrowserWindow | undefined {
  const window = runtimeProcessMonitorWindow;
  const senderFrame = event.senderFrame;
  if (window === undefined || window.isDestroyed() || event.sender !== window.webContents ||
    runtimeProcessMonitorBroker.binding?.monitorEndpoint !== event.sender ||
    BrowserWindow.fromWebContents(event.sender) !== window || window.webContents !== event.sender ||
    senderFrame === undefined || senderFrame !== event.sender.mainFrame ||
    !isRuntimeProcessMonitorNavigation(senderFrame.url) ||
    !isRuntimeProcessMonitorNavigation(event.sender.getURL())) return undefined;
  return window;
}

function assertFocusedTrustedIpcSender(event: IpcMainInvokeEvent): BrowserWindow {
  assertTrustedIpcSender(event);
  const owner = trustedApplicationWindowForContents(event.sender);
  if (owner === undefined || owner.isDestroyed() || !owner.isFocused()) {
    throw new Error("Desktop user gesture requires a focused trusted Joko application window.");
  }
  return owner;
}

function openWithDocumentOccurrence(value: unknown): unknown {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)["documentOccurrence"]
    : undefined;
}

function desktopOpenWithActionScope(
  event: IpcMainInvokeEvent,
  occurrence: unknown
): NativeFileActionScope {
  assertTrustedIpcSender(event);
  if (desktopOpenWithApplicationWindowForContents(event.sender, true) === undefined) {
    throw new Error("Open-with IPC is restricted to a primary or Task application window.");
  }
  const owner = desktopOpenWithDocuments.requireCurrent(event.sender, occurrence);
  return Object.freeze({
    id: owner.occurrence,
    isCurrent: () => !quitting && !event.sender.isDestroyed() &&
      desktopOpenWithDocuments.isCurrent(event.sender, owner.occurrence) &&
      desktopOpenWithApplicationWindowForContents(event.sender, true) !== undefined
  });
}

function captureDesktopOpenWithDocumentForSender(
  event: Pick<IpcMainInvokeEvent, "sender" | "senderFrame">,
  claim: string
): string | undefined {
  if (desktopOpenWithApplicationWindowForContents(event.sender, false) === undefined) return undefined;
  if (!isTrustedDesktopIpcSender(event)) {
    desktopOpenWithDocuments.retire(event.sender);
    return undefined;
  }
  installDesktopOpenWithWindowLifecycle(event.sender);
  return desktopOpenWithDocuments.capture(event.sender, claim).current.occurrence;
}

function installDesktopOpenWithWindowLifecycle(contents: WebContents): void {
  if (desktopOpenWithWindowLifecycles.has(contents)) return;
  let retired = false;
  const verifyCommittedDocument = (): void => {
    if (desktopOpenWithApplicationWindowForContents(contents, true) === undefined) retire();
  };
  const retire = (): void => {
    if (retired) return;
    retired = true;
    contents.removeListener("did-navigate", verifyCommittedDocument);
    contents.removeListener("did-frame-finish-load", verifyCommittedDocument);
    contents.removeListener("render-process-gone", retire);
    contents.removeListener("destroyed", retire);
    if (desktopOpenWithWindowLifecycles.get(contents)?.retire === retire) {
      desktopOpenWithWindowLifecycles.delete(contents);
    }
    desktopOpenWithDocuments.retire(contents);
  };
  desktopOpenWithWindowLifecycles.set(contents, { retire });
  // These events occur after a replacement commits. Merely starting a
  // navigation is intentionally not a retirement boundary.
  contents.on("did-navigate", verifyCommittedDocument);
  contents.on("did-frame-finish-load", verifyCommittedDocument);
  contents.once("render-process-gone", retire);
  contents.once("destroyed", retire);
}

function desktopOpenWithApplicationWindowForContents(
  contents: WebContents,
  requireTrustedNavigation: boolean
): BrowserWindow | undefined {
  const owner = BrowserWindow.fromWebContents(contents);
  if (owner === null || owner.isDestroyed() || owner.webContents !== contents) return undefined;
  const owned = owner === mainWindow || ownedSessionWindowForContents(contents) === owner;
  if (!owned) return undefined;
  return !requireTrustedNavigation || trustedApplicationWindowForContents(contents) === owner ? owner : undefined;
}

function createWindowsOpenWithApps(): WindowsOpenWithApps {
  let consoleCodepage: Promise<number | undefined> | undefined;
  const iconCache = new Map<string, string | null>();
  const windowsRoot = process.env["SystemRoot"] ?? process.env["WINDIR"];
  const systemExecutable = (name: string): string | undefined => {
    if (windowsRoot === undefined) return undefined;
    const candidate = join(windowsRoot, "System32", name);
    return isLocalWindowsDrivePath(candidate) ? candidate : undefined;
  };
  const chcpExecutable = systemExecutable("chcp.com");
  const registryExecutable = systemExecutable("reg.exe");
  const readConsoleCodepage = (): Promise<number | undefined> => {
    if (chcpExecutable === undefined) return Promise.resolve(undefined);
    consoleCodepage ??= new Promise<number | undefined>((resolveCodepage) => {
      execFile(chcpExecutable, [], { windowsHide: true, timeout: 3_000, encoding: "utf8" }, (error, stdout) => {
        resolveCodepage(error === null ? parseWindowsConsoleCodepage(String(stdout ?? "")) : undefined);
      });
    }).then(codepage => {
      if (codepage === undefined) consoleCodepage = undefined;
      return codepage;
    }, () => { consoleCodepage = undefined; return undefined; });
    return consoleCodepage;
  };
  return new WindowsOpenWithApps({
    platform: process.platform,
    environment: process.env,
    queryRegistry: async (keyPath, arguments_, signal) => {
      if (registryExecutable === undefined) return "";
      const codepage = await readConsoleCodepage();
      if (signal.aborted) return "";
      const bytes = await new Promise<Buffer | undefined>((resolveOutput) => {
        execFile(
          registryExecutable,
          ["query", keyPath, ...arguments_],
          { windowsHide: true, timeout: 5_000, maxBuffer: 1024 * 1024, encoding: "buffer", signal },
          (error, stdout) => {
            resolveOutput(error === null && Buffer.isBuffer(stdout) ? stdout : undefined);
          }
        );
      });
      return bytes === undefined ? "" : decodeWindowsRegistryOutput(bytes, codepage);
    },
    inspectExecutable: inspectWindowsOpenWithExecutable,
    getAppIcon: async (executable) => {
      const key = executable.toLowerCase();
      if (iconCache.has(key)) return iconCache.get(key) ?? null;
      let timeout: NodeJS.Timeout | undefined;
      try {
        const icon = await Promise.race([
          app.getFileIcon(executable, { size: "small" }),
          new Promise<undefined>((resolveTimeout) => {
            timeout = setTimeout(() => resolveTimeout(undefined), 4_000);
          })
        ]);
        const value = icon !== undefined && !icon.isEmpty() ? icon.toDataURL() : null;
        iconCache.set(key, value);
        return value;
      } catch {
        iconCache.set(key, null);
        return null;
      } finally {
        if (timeout !== undefined) clearTimeout(timeout);
      }
    },
    spawnDetached: spawnWindowsOpenWithApplication
  });
}

async function inspectWindowsOpenWithExecutable(candidate: string): Promise<WindowsExecutableSnapshot | undefined> {
  try {
    if (process.platform !== "win32" || !isLocalWindowsDrivePath(candidate)) return undefined;
    const canonicalPath = await realpath(candidate);
    if (!isLocalWindowsDrivePath(canonicalPath) ||
      !sameWindowsPath(await realpath(canonicalPath), canonicalPath)) return undefined;
    const info = await lstat(canonicalPath, { bigint: true });
    if (!info.isFile() || info.isSymbolicLink()) return undefined;
    const identity = createHash("sha256").update([
      info.dev,
      info.ino,
      info.size,
      info.mtimeNs,
      info.ctimeNs,
      info.birthtimeNs
    ].map((value) => value.toString()).join(":"), "utf8").digest("hex");
    return Object.freeze({ canonicalPath, identity });
  } catch {
    return undefined;
  }
}

function spawnWindowsOpenWithApplication(executable: string, file: string): Promise<string> {
  return new Promise((resolveSpawn) => {
    let settled = false;
    const settle = (result: string): void => {
      if (settled) return;
      settled = true;
      resolveSpawn(result);
    };
    try {
      const child = spawn(executable, [file], { detached: true, stdio: "ignore", windowsHide: false });
      child.once("error", () => settle("The selected application could not be started."));
      child.once("spawn", () => {
        child.unref();
        settle("");
      });
    } catch {
      settle("The selected application could not be started.");
    }
  });
}

function sameWindowsPath(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function assertLocalSharingOwner(event: IpcMainInvokeEvent, occurrence: unknown, profileId: unknown, serverId: unknown) {
  const document = assertCurrentMainApplicationDocumentSender(event, occurrence);
  const managed = managedOrchestratorStatus;
  if (managed.state !== "ready" || managed.connection.profileId !== profileId || managed.connection.serverId !== serverId) {
    throw new Error("The original local sharing owner is unavailable.");
  }
  return document;
}

function managedDesktopHostAuthority(profileId: string, serverId: string, signal: AbortSignal) {
  const runtime = managedOrchestratorRuntime;
  const connection = managedOrchestratorConnection;
  if (runtime === undefined || connection === undefined || managedOrchestratorStatus.state !== "ready" ||
    profileId !== connection.profileId || serverId !== connection.serverId ||
    !sameManagedOrchestratorConnection(runtime.connection, connection) || managedOrchestratorExitFence.shutdownStarted) {
    throw new Error("Managed Desktop host authority is unavailable.");
  }
  return {
    connection,
    signal,
    readAuthKey: readCredential,
    readDesktopHostAuthKey: runtime.readDesktopHostAuthKey,
    isAuthorityCurrent: (candidate: DesktopManagedOrchestratorConnection) => managedOrchestratorStatus.state === "ready" &&
      managedOrchestratorRuntime === runtime && managedOrchestratorConnection === connection &&
      !managedOrchestratorExitFence.shutdownStarted &&
      sameManagedOrchestratorConnection(managedOrchestratorStatus.connection, candidate) &&
      sameManagedOrchestratorConnection(connection, candidate) &&
      sameManagedOrchestratorConnection(runtime.connection, candidate)
  };
}

async function withLocalDesktopAgentManagement<T>(event: IpcMainInvokeEvent, occurrence: unknown,
  action: (rpc: Client<typeof DesktopLocalAgentService>, signal: AbortSignal, origin: string, assertCurrent: () => void) => Promise<T>): Promise<T> {
  return withLocalDesktopHostTransport(event, occurrence, (transport, signal, origin, assertCurrent) =>
    action(createClient(DesktopLocalAgentService, transport), signal, origin, assertCurrent));
}

async function withLocalDesktopHostTransport<T>(event: IpcMainInvokeEvent, occurrence: unknown,
  action: (transport: Transport, signal: AbortSignal, origin: string, assertCurrent: () => void) => Promise<T>): Promise<T> {
  const assertDocument = () => { assertCurrentMainApplicationDocumentSender(event, occurrence); };
  assertDocument();
  const status = managedOrchestratorStatus;
  if (status.state !== "ready") throw new Error("The local Joko node is unavailable.");
  const captured = status.connection;
  const lifetime = new AbortController();
  const authority = managedDesktopHostAuthority(captured.profileId, captured.serverId, lifetime.signal);
  const assertCurrent = () => {
    lifetime.signal.throwIfAborted();
    assertDocument();
    if (!authority.isAuthorityCurrent(captured)) throw new Error("The local Joko node changed.");
  };
  const contents = event.sender;
  const abort = () => lifetime.abort();
  const navigate = (_event: unknown, _url: string, inPlace: boolean, mainFrame: boolean) => {
    if (mainFrame && !inPlace) abort();
  };
  contents.on("did-start-navigation", navigate);
  contents.once("destroyed", abort);
  contents.once("render-process-gone", abort);
  try {
    return await withManagedDesktopHostAuthority(authority, async transport => {
      assertCurrent();
      const result = await action(transport, lifetime.signal, captured.origin, assertCurrent);
      assertCurrent();
      return result;
    });
  } finally {
    contents.removeListener("did-start-navigation", navigate);
    contents.removeListener("destroyed", abort);
    contents.removeListener("render-process-gone", abort);
  }
}

function nativeFileActionScope(event: IpcMainInvokeEvent): NativeFileActionScope {
  const contents = event.sender;
  const existing = nativeFileActionScopes.get(contents);
  if (existing !== undefined) return existing;
  const frame = event.senderFrame;
  let active = true;
  const scope: NativeFileActionScope = {
    id: randomUUID(),
    isCurrent: () => active && !quitting && !contents.isDestroyed() && !contents.isCrashed()
      && contents.mainFrame === frame && trustedApplicationWindowForContents(contents) !== undefined
  };
  const retire = (): void => {
    if (!active) return;
    active = false;
    nativeFileClipboard?.retireScope(scope.id);
    nativeFileOpener?.retireScope(scope.id);
    roomHtmlWindows.retire(scope.id);
    nativeArtifactSourceRevealer?.retireScope(scope.id);
    nativeWorkspaceFileSource?.retireScope(scope.id);
    nativeWorkspaceDirectoryDownload?.retireScope(scope.id);
    portableSessionSave.retire(scope);
    rosterExports.retireScope(scope.id);
    if (nativeFileActionScopes.get(contents) === scope) nativeFileActionScopes.delete(contents);
    contents.removeListener("did-start-navigation", navigate);
    contents.removeListener("destroyed", retire);
    contents.removeListener("render-process-gone", retire);
  };
  const navigate = (_event: unknown, _url: string, isInPlace: boolean, isMainFrame: boolean): void => { if (isMainFrame && !isInPlace) retire(); };
  contents.on("did-start-navigation", navigate);
  contents.once("destroyed", retire);
  contents.once("render-process-gone", retire);
  nativeFileActionScopes.set(contents, scope);
  return scope;
}

function trackExtensionLibraryGestureScope(contents: WebContents): void {
  if (contents.isDestroyed() || contents.isCrashed()) throw new Error("Extension Library document is unavailable.");
  if (extensionLibraryGestureScopes.has(contents)) return;
  extensionLibraryGestureScopes.add(contents);
  const retire = (): void => {
    extensionLibraryGestures.retireScope(contents);
    extensionLibraryGestureScopes.delete(contents);
    contents.removeListener("did-start-navigation", navigate);
    contents.removeListener("destroyed", retire);
    contents.removeListener("render-process-gone", retire);
  };
  const navigate = (_event: unknown, _url: string, isInPlace: boolean, isMainFrame: boolean): void => {
    if (isMainFrame && !isInPlace) retire();
  };
  contents.on("did-start-navigation", navigate);
  contents.once("destroyed", retire);
  contents.once("render-process-gone", retire);
}

function ownedSessionWindowForContents(contents: WebContents): BrowserWindow | undefined {
  const window = BrowserWindow.fromWebContents(contents);
  return window !== null && !window.isDestroyed() && window.webContents === contents
    && sessionWindows.get(window.id) === window && sessionWindows.hasContents(contents) ? window : undefined;
}

function trustedApplicationWindowForContents(contents: WebContents): BrowserWindow | undefined {
  const owner = BrowserWindow.fromWebContents(contents);
  if (owner === null || owner.isDestroyed() || owner.webContents !== contents) return undefined;
  if (owner === mainWindow) return isAllowedPrimaryWindowNavigation(contents.getURL(), navigationPolicy) ? owner : undefined;
  const sessionOwner = sessionWindows.ownerForContents(contents);
  if (sessionOwner !== undefined && ownedSessionWindowForContents(contents) === owner
    && isAllowedSessionWindowNavigation(contents.getURL(), sessionOwner.sessionId, navigationPolicy)) return owner;
  const partner = partnerWindows.get(contents);
  if (partner?.window === owner && isAllowedPartnerWindowNavigation(contents.getURL(), partner.owner, navigationPolicy)) return owner;
  const extensionOwner = extensionWindowIdsByContents.get(contents);
  return extensionOwner !== undefined && extensionWindows.get(desktopExtensionWindowKey(extensionOwner)) === owner
    && isAllowedExtensionWindowNavigation(contents.getURL(), extensionOwner, navigationPolicy) ? owner : undefined;
}

function isTrustedApplicationContents(contents: WebContents): boolean {
  const owner = trustedApplicationWindowForContents(contents);
  return owner !== undefined && isAllowedMainFrameNavigation(contents.getURL(), navigationPolicy);
}

function bindNativeTrackpadForApplicationWindow(window: BrowserWindow, portal?: {
  readonly bootstrapBaseUrl: () => string;
  readonly isCurrent: () => boolean;
}): void {
  const contents = window.webContents;
  let swipeDocument: string | undefined;
  installNativeTrackpad(window, {
    directory: resolve(app.isPackaged ? process.resourcesPath : sourceDirectory, "native-trackpad"),
    ...(window === mainWindow ? { onSessionSwipe: (phase: "begin" | "end" | "cancel") => {
      const occurrence = mainWindowDocuments.currentFor(contents);
      const started = swipeDocument;
      swipeDocument = phase === "begin" ? occurrence : undefined;
      if (occurrence === undefined || (phase !== "begin" && started !== occurrence)
        || quitting || mainWindow !== window || window.isDestroyed() || contents.isDestroyed()
        || contents.isCrashed() || contents.isLoadingMainFrame() || !isTrustedApplicationContents(contents)) return;
      const gated = desktopUpdateStartupPhase !== undefined || !window.isFocused();
      try { contents.send(DESKTOP_CHANNELS.sessionHistorySwipe, occurrence, gated ? "cancel" : phase); }
      catch { swipeDocument = undefined; } // The main document can retire before dispatch.
    } } : {}),
    ...(portal === undefined ? {} : { bootstrapBaseUrl: portal.bootstrapBaseUrl }),
    isCurrent: () => !quitting && (portal?.isCurrent() ?? trustedApplicationWindowForContents(contents) === window)
  });
}

function isTrustedClipboardWriteContents(contents: WebContents): boolean {
  const owner = trustedApplicationWindowForContents(contents);
  return owner !== undefined
    && (owner === mainWindow || sessionWindows.hasContents(contents))
    && isAllowedMainFrameNavigation(contents.getURL(), navigationPolicy);
}

function assertGlobalVoiceOwnerSender(event: IpcMainInvokeEvent): void {
  assertTrustedIpcSender(event);
  if (event.sender !== mainWindow?.webContents) {
    throw new Error("Global voice control is restricted to the owner application window.");
  }
}

function assertGlobalVoiceSettingsSender(event: IpcMainInvokeEvent): void {
  assertTrustedIpcSender(event);
  if (event.sender === mainWindow?.webContents || sessionWindows.hasContents(event.sender)) return;
  throw new Error("Global voice settings are restricted to a trusted application window.");
}

function assertFocusedGlobalVoiceSettingsSender(event: IpcMainInvokeEvent): void {
  assertGlobalVoiceSettingsSender(event);
  const owner = BrowserWindow.fromWebContents(event.sender);
  if (owner === null || owner.isDestroyed() || !owner.isFocused()) {
    throw new Error("Global voice permission requests require the application window to be focused.");
  }
}

function assertGlobalVoiceOverlaySender(event: IpcMainInvokeEvent): BrowserWindow {
  const window = BrowserWindow.fromWebContents(event.sender);
  if (window === null
    || window !== globalVoiceOverlayWindow
    || window.isDestroyed()
    || event.sender !== window.webContents
    || event.senderFrame !== event.sender.mainFrame
    || !isAllowedGlobalVoiceOverlayNavigation(event.senderFrame?.url ?? "", navigationPolicy)) {
    throw new Error("Global voice overlay IPC did not originate from the trusted overlay frame.");
  }
  return window;
}

function assertTrustedInspectorWindowSender(event: IpcMainInvokeEvent): BrowserWindow {
  const window = BrowserWindow.fromWebContents(event.sender);
  const entry = window === null ? undefined : inspectorWindows.get(window);
  if (
    window === null ||
    entry === undefined ||
    window.isDestroyed() ||
    event.sender !== window.webContents ||
    event.senderFrame !== event.sender.mainFrame ||
    event.sender.getURL() !== INSPECTOR_WINDOW_URL ||
    entry.owner.isDestroyed() ||
    entry.owner !== mainWindow ||
    mainWindow === undefined || entry.lifecycle.owns(mainWindow, window) !== true
  ) {
    throw new Error("Inspector IPC did not originate from the trusted detached Inspector main frame.");
  }
  return window;
}
