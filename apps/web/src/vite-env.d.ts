/// <reference types="vite/client" />

interface JokoDesktopFile {
  readonly name: string;
  readonly mediaType: string;
  readonly bytes: Uint8Array;
}

interface JokoDesktopAppInfo {
  readonly name: string;
  readonly defaultDeviceName: string;
  readonly version: string;
  readonly platform: string;
  readonly electronVersion: string;
  readonly persistentCredentialStorage: boolean;
}

type JokoDesktopCodeHostLoginScope = Pick<import("@joko/contracts").SessionCodeHostLoginScope,
  "sessionId" | "targetId" | "generation" | "referenceKey"> & {
    readonly profileId: string;
    readonly serverId: string;
    readonly scopeId: string;
  };

type JokoDesktopCodeHostLoginState =
  | { readonly phase: "unavailable" | "ready" | "starting" | "connected" | "failed" }
  | { readonly phase: "authorizing"; readonly code: string };

interface JokoDesktopCodeHostLogin {
  status(scope: JokoDesktopCodeHostLoginScope): Promise<JokoDesktopCodeHostLoginState>;
  start(scope: JokoDesktopCodeHostLoginScope): Promise<JokoDesktopCodeHostLoginState>;
  cancel(scope: JokoDesktopCodeHostLoginScope): Promise<void>;
}

interface JokoDesktopAttentionKey {
  readonly ownerId: string;
  readonly sessionId: string;
}

interface JokoDesktopDiscoveredNode {
  readonly serverId: string;
  readonly displayName: string;
  readonly origin: string;
  readonly version: string;
  readonly apiVersion: string;
  readonly pairingEnabled: boolean;
  readonly lastSeenAt: number;
}

interface JokoDesktopManagedOrchestratorConnection {
  readonly profileId: string;
  readonly deviceId: string;
  readonly serverId: string;
  readonly name: string;
  readonly origin: string;
  readonly endpointPublicKey?: string;
}

type JokoDesktopManagedOrchestratorStatus =
  | { readonly state: "disabled" }
  | { readonly state: "starting" }
  | { readonly state: "ready"; readonly connection: JokoDesktopManagedOrchestratorConnection }
  | {
    readonly state: "retryableError";
    readonly reason: "serviceUnavailable" | "startFailed" | "databaseCorrupted";
  }
  | {
    readonly state: "recoveryRequired";
    readonly reason: "credentialUnavailable" | "credentialRejected" | "identityConflict";
  };

type JokoDesktopUpdateCheckResult =
  | { readonly status: "available"; readonly version: string }
  | { readonly status: "up-to-date" }
  | { readonly status: "failed"; readonly errorKind: JokoDesktopUpdateErrorKind }
  | { readonly status: "unavailable"; readonly reason: JokoDesktopUpdateUnavailableReason }
  | { readonly status: "manual-download"; readonly reason: JokoDesktopUpdateManualDownloadReason };

type JokoDesktopUpdateErrorKind =
  | "configuration"
  | "check"
  | "download"
  | "orchestrator-shutdown"
  | "apply";

type JokoDesktopUpdateUnavailableReason =
  | "development"
  | "feed-unconfigured"
  | "versionless-build"
  | "updater-disabled";

type JokoDesktopUpdateManualDownloadReason =
  | "linux-manual-only"
  | "unsupported-platform";

type JokoDesktopUpdateStatus = (
  | { readonly status: "idle"; readonly availability: "available" }
  | {
    readonly status: "idle";
    readonly availability: "unavailable";
    readonly reason: JokoDesktopUpdateUnavailableReason;
  }
  | { readonly status: "checking" }
  | {
    readonly status: "downloading";
    readonly version: string;
    readonly progress: number;
    readonly transferred: number;
    readonly total: number;
    readonly bytesPerSecond: number;
  }
  | {
    readonly status: "superseding";
    readonly version: string;
    readonly nextVersion: string;
    readonly progress: number;
    readonly transferred: number;
    readonly total: number;
    readonly bytesPerSecond: number;
  }
  | { readonly status: "ready"; readonly version: string }
  | { readonly status: "error"; readonly errorKind: JokoDesktopUpdateErrorKind; readonly version?: string }
  | { readonly status: "manual-download"; readonly reason: JokoDesktopUpdateManualDownloadReason }
) & { readonly startup?: true };

type JokoDesktopUpdateRelaunchResult =
  | { readonly accepted: true }
  | {
    readonly accepted: false;
    readonly reason: "not-ready" | "busy" | "orchestrator-shutdown-failed" | "apply-failed";
  };

interface JokoDesktopMainWindowCloseSettings {
  readonly behavior: "tray" | "minimize" | "quit" | null;
  readonly revision: number;
}

interface JokoDesktopLoginItemState {
  readonly available: boolean;
  readonly enabled: boolean;
  readonly requiresApproval: boolean;
  readonly unavailableReason?: "platform" | "development";
}

interface JokoDesktopWallpaperSettings {
  readonly plugin?: import("@joko/contracts").PluginWallpaperOwner;
  readonly playlist?: import("@joko/contracts").WallpaperPlaylist;
  readonly version: 1;
  readonly revision: number;
  readonly mode: "none" | "custom" | import("@joko/contracts").WallpaperPreset;
  readonly maskOpacity: number;
  readonly motion?: "static" | "dynamic";
  readonly appIcon?: "default" | "night" | "mark" | "portrait";
  readonly visibility?: number | null;
  readonly blur?: number | null;
  readonly customImage: {
    readonly video?: true;
    readonly id: string;
    readonly url: string;
    readonly width: number;
    readonly height: number;
  } | null;
}

interface JokoDesktopWallpaperSettingsChange {
  readonly pluginMedia?: import("@joko/contracts").PluginWallpaperInput | null;
  readonly expectedRevision: number;
  readonly mode?: JokoDesktopWallpaperSettings["mode"];
  readonly maskOpacity?: number;
  readonly motion?: "static" | "dynamic";
  readonly appIcon?: "default" | "night" | "mark" | "portrait";
  readonly visibility?: number | null;
  readonly blur?: number | null;
}

type JokoDesktopWallpaperImportResult =
  | { readonly cancelled: true }
  | { readonly cancelled: false; readonly settings: JokoDesktopWallpaperSettings };

type JokoDesktopCopyFileResult =
  | { readonly status: "copied" | "cancelled" | "unknown" | "unavailable" | "blocked" }
  | { readonly status: "failed"; readonly reason: "capacity" | "storage" | "helper" };

type JokoDesktopOpenFileResult =
  | { readonly status: "opened" | "cancelled" | "unknown" | "unavailable" }
  | { readonly status: "failed"; readonly reason: "capacity" | "storage" | "open" };

interface JokoDesktopOpenWithApp {
  readonly appId: string;
  readonly label: string;
  readonly iconDataUrl?: string;
}

type JokoDesktopListOpenWithAppsResult =
  | { readonly status: "listed"; readonly listOccurrence: string; readonly apps: readonly JokoDesktopOpenWithApp[] }
  | { readonly status: "cancelled" | "unavailable" | "failed" };

type JokoDesktopRevealArtifactSourceResult =
  | { readonly status: "revealed" | "cancelled" | "unknown" | "unavailable" }
  | { readonly status: "failed"; readonly reason: "capacity" | "reveal" };

interface JokoDesktopWorkspaceFileSourceRequest {
  readonly requestId: string;
  readonly profileId: string;
  readonly serverId: string;
  readonly workspaceId: string;
  readonly path: string;
  readonly revision: string;
  readonly action: "open" | "reveal" | "preview";
}

interface JokoDesktopWorkspaceFileSourceResult {
  readonly status: "opened" | "revealed" | "previewed" | "cancelled" | "unavailable" | "failed";
}

interface JokoDesktopAutoRelaunchSettings {
  readonly autoRelaunchOnIdle: boolean;
  readonly isCustomized: boolean;
  readonly defaultAutoRelaunchOnIdle: boolean;
}

type JokoDesktopRemoteDesktopPermissionStatus = import("@joko/contracts").DesktopRemoteDesktopPermissionStatus;
type JokoDesktopRemoteDesktopPermissions = import("@joko/contracts").DesktopRemoteDesktopPermissions;
type JokoDesktopRemoteDesktopSnapshot = import("@joko/contracts").DesktopRemoteDesktopSnapshot;
type JokoDesktopRemoteDesktopWindowsSupport = import("@joko/contracts").DesktopRemoteDesktopWindowsSupport;

interface JokoDesktopUpdateChannelSettings {
  readonly enableBeta: boolean;
  readonly isCustomized: boolean;
  readonly defaultEnableBeta: boolean;
}

type JokoDesktopNativeTaskStatusPhase = "running" | "interaction" | "completed" | "error";
type JokoDesktopNativeTaskStatusDecision = "allow" | "allowForSession" | "deny";
type JokoDesktopNativeTaskStatusSoundId = "none" | "startup-chime" | "ring-chime" | "item-found" |
  "gem-collect" | "item-fanfare" | "victory-fanfare" | "error-buzz" | "secret-chime";
type JokoDesktopNativeTaskStatusSoundChoice =
  | { readonly type: "builtin"; readonly id: JokoDesktopNativeTaskStatusSoundId }
  | { readonly type: "custom"; readonly path: string; readonly name: string };

interface JokoDesktopNativeTaskStatusSettings {
  readonly enabled: boolean;
  readonly display: { readonly mode: "all" } | {
    readonly mode: "display";
    readonly displayId: number;
    readonly displayName?: string;
    readonly displayIndex?: number;
    readonly displayBounds?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
  };
  readonly layout: "compact" | "normal";
  readonly sounds: {
    readonly enabled: boolean;
    readonly sounds: Readonly<Record<"start" | "attention" | "complete" | "error" | "select", JokoDesktopNativeTaskStatusSoundChoice>>;
  };
}

interface JokoDesktopNativeTaskStatusDisplay {
  readonly id: number;
  readonly name: string;
  readonly primary: boolean;
  readonly bounds: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
}

type JokoDesktopNativeTaskStatusSnapshot = import("@joko/contracts").NativeTaskStatusSnapshot;

type JokoDesktopNativeTaskStatusAction =
  | { readonly kind: "focus"; readonly sessionId: string; readonly entryToken?: string }
  | { readonly kind: "completion"; readonly action: "archive" | "markRead"; readonly sessionId: string; readonly entryToken: string }
  | {
      readonly kind: "permission";
      readonly sessionId: string;
      readonly interactionId: string;
      readonly generation: string;
      readonly decision: JokoDesktopNativeTaskStatusDecision;
    };

type JokoDesktopCapability =
  | "files.copy"
  | "files.open"
  | "files.draftThumbnail"
  | "files.openWith"
  | "files.revealSource"
  | "files.openWorkspaceSource"
  | "files.systemWorkspacePreview"
  | "files.workspaceDirectoryDownload"
  | "hardware.dedicatedInput"
  | "hardware.nativeGamepad"
  | "app.info"
  | "development.personal"
  | "app.update"
  | "attention.badge"
  | "appearance.zoom"
  | "appearance.wallpaper"
  | "appearance.dockIcon"
  | "application.menu"
  | "extension.libraryGestures"
  | "extension.libraryLocationPicker"
  | "projects.directoryPicker"
  | "extension.windows"
  | "inspector.detach"
  | "inspector.tabs"
  | "layout.reset"
  | "layout.inspectorWidth"
  | "layout.inspectorWidthScope"
  | "microphone.lifecycle"
  | "native.taskStatus"
  | "native.localAgents"
  | "native.browserHostReview"
  | "navigation.deepLinks"
  | "navigation.sessionHistory"
  | "navigation.sessionSwipe"
  | "notifications.session"
  | "page.search"
  | "power.keepAwake"
  | "away.guard"
  | "window.loginItem"
  | "native.menuBar"
  | "provider.modelCatalogLifecycle"
  | "runtime.desktopProcessUsage"
  | "runtime.processMonitorWindow"
  | "remote.desktopHost"
  | "remote.desktopViewer"
  | "selection.quote.contextMenu"
  | "session.windows"
  | "region.capture"
  | "voice.globalDictation"
  | "window.activationClick"
  | "window.mainCloseBehavior";

type JokoDesktopDeepLinkSettingsSection =
  | "general"
  | "personalization"
  | "providers"
  | "voice"
  | "shortcuts"
  | "taskStatus"
  | "import"
  | "connections"
  | "tools"
  | "automation"
  | "about";

interface JokoDesktopDriverNotice {
  readonly profileId: string;
  readonly deviceId: string;
  readonly serverId: string;
  readonly connectionGeneration: number;
  readonly serviceGeneration: string;
  readonly version: string;
  readonly at: number;
}

type JokoDesktopDeepLinkNavigation =
  | import("@joko/contracts").PartnerNetworkAlertDestination
  | { readonly kind: "projectLink"; readonly link: string }
  | { readonly kind: "networkMessageLink"; readonly link: string }
  | { readonly kind: 'deviceInvitation'; readonly invitation: string }
  | { readonly kind: 'deviceApproval'; readonly link: string }
  | {
      readonly kind: "session";
      readonly sessionId: string;
      readonly profileId?: string;
      readonly serverId?: string;
      readonly messageId?: string;
      readonly messageEventId?: string;
    }
  | { readonly kind: "settings"; readonly section: JokoDesktopDeepLinkSettingsSection; readonly driver?: JokoDesktopDriverNotice }
  | { readonly kind: "portable"; readonly file?: JokoDesktopFile };

interface JokoDesktopDeepLinkDelivery {
  readonly documentOccurrence: string;
  readonly deliveryOccurrence: number;
  readonly navigation: JokoDesktopDeepLinkNavigation;
}

interface JokoDesktopDeepLinkAcknowledgement {
  readonly documentOccurrence: string;
  readonly deliveryOccurrence: number;
}

interface JokoDesktopPartnerWindowOwner {
  readonly kind: "private" | "group";
  readonly profileId: string;
  readonly serverId: string;
  readonly conversationId: string;
  readonly messageLink?: string;
}

type JokoDesktopConversationDragTarget =
  | {
      readonly profileId: string;
      readonly sessionId: string;
      readonly messageEventId?: string;
      readonly messageId?: string;
    }
  | { readonly partnerWindow: JokoDesktopPartnerWindowOwner };

type JokoDesktopSessionDragPreviewRequest = JokoDesktopConversationDragTarget & {
  readonly gestureId: string;
  readonly label: string;
  readonly hint: string;
  readonly palette: {
    readonly surface: string;
    readonly border: string;
    readonly text: string;
    readonly muted: string;
    readonly accent: string;
  };
};

interface JokoWaylandVoiceStatus {
  readonly state: "disabled" | "connecting" | "available" | "bound" | "unavailable" | "identity" | "dependency";
  readonly hyprland: boolean;
  readonly trigger?: string;
}

interface JokoDesktopGlobalVoiceShortcut {
  readonly code: string;
  readonly meta: boolean;
  readonly ctrl: boolean;
  readonly alt: boolean;
  readonly shift: boolean;
  readonly fn: boolean;
}

type JokoDesktopGlobalVoiceGeneration = string;

type JokoDesktopGlobalVoiceCommand =
  | { readonly type: "replay"; readonly generation: JokoDesktopGlobalVoiceGeneration; readonly original: JokoDesktopGlobalVoiceGeneration }
  | { readonly type: "start"; readonly generation: JokoDesktopGlobalVoiceGeneration; readonly targetCategory?: import("@joko/contracts").VoiceInputTarget }
  | { readonly type: "submit"; readonly generation: JokoDesktopGlobalVoiceGeneration }
  | { readonly type: "cancel"; readonly generation: JokoDesktopGlobalVoiceGeneration }
  | { readonly type: "retry"; readonly generation: JokoDesktopGlobalVoiceGeneration; readonly targetCategory?: import("@joko/contracts").VoiceInputTarget };

type JokoDesktopGlobalVoiceStatus =
  | { readonly state: "idle"; readonly generation: JokoDesktopGlobalVoiceGeneration }
  | { readonly state: "starting"; readonly generation: JokoDesktopGlobalVoiceGeneration }
  | { readonly state: "listening"; readonly generation: JokoDesktopGlobalVoiceGeneration; readonly transcript: string }
  | { readonly state: "submitting"; readonly generation: JokoDesktopGlobalVoiceGeneration; readonly transcript: string }
  | { readonly state: "error"; readonly generation: JokoDesktopGlobalVoiceGeneration; readonly errorKind: "unsupported" | "permission" | "microphone" | "service" | "empty" | "insertion" | "retryAudio" };

interface DesktopRuntimeProcessMonitorOwner {
  readonly version: 1;
  readonly profileId: string;
  readonly serverId: string;
  readonly connectionGeneration: string;
  readonly snapshotGeneration: string;
}

interface DesktopRuntimeProcessMonitorProcessBase {
  readonly backendId: string;
  readonly pid: number;
  readonly cpuPercent: number;
  readonly memoryKb: number;
  readonly processCount: number;
}

interface DesktopRuntimeProcessMonitorControlPlaneProcess extends DesktopRuntimeProcessMonitorProcessBase {
  readonly role: "control-plane";
  readonly terminable: false;
  readonly sessionId?: never;
  readonly generation?: never;
  readonly processInstanceId?: never;
}

interface DesktopRuntimeProcessMonitorTaskHostProcess extends DesktopRuntimeProcessMonitorProcessBase {
  readonly role: "task-host";
  readonly sessionId: string;
  readonly generation: number;
  readonly terminable: boolean;
  readonly processInstanceId?: string;
}

type DesktopRuntimeProcessMonitorProcess =
  | DesktopRuntimeProcessMonitorControlPlaneProcess
  | DesktopRuntimeProcessMonitorTaskHostProcess;

type DesktopRuntimeProcessRole = "main" | "renderer" | "gpu" | "utility";

interface DesktopRuntimeProcessMetric {
  readonly role: DesktopRuntimeProcessRole;
  readonly pid: number;
  readonly label: string | null;
  readonly cpuPercent: number;
  readonly memoryKb: number;
  readonly processCount: 1;
}

interface DesktopRuntimeProcessSample {
  readonly version: 1;
  readonly capturedAt: number;
  readonly processes: readonly DesktopRuntimeProcessMetric[];
}

interface DesktopRuntimeProcessMonitorBackendBase {
  readonly backendId: string;
  readonly backendGeneration: string;
  readonly backendName: string;
  readonly usageSupported: boolean;
  readonly terminateSupported: boolean;
}

interface DesktopRuntimeProcessMonitorReadyBackend extends DesktopRuntimeProcessMonitorBackendBase {
  readonly state: "ready";
  readonly capturedAt: number;
  readonly error?: never;
  readonly processes: readonly DesktopRuntimeProcessMonitorProcess[];
}

interface DesktopRuntimeProcessMonitorErrorBackend extends DesktopRuntimeProcessMonitorBackendBase {
  readonly state: "error";
  readonly capturedAt?: never;
  readonly error: string;
  readonly processes?: never;
}

type DesktopRuntimeProcessMonitorBackend =
  | DesktopRuntimeProcessMonitorReadyBackend
  | DesktopRuntimeProcessMonitorErrorBackend;

interface DesktopRuntimeProcessMonitorSession {
  readonly sessionId: string;
  readonly backendId: string;
  readonly sessionName: string;
  readonly generation: string;
}

interface DesktopRuntimeProcessMonitorSnapshot {
  readonly locale: "en" | "zh-CN" | "en-XA";
  readonly backends: readonly DesktopRuntimeProcessMonitorBackend[];
  readonly sessions: readonly DesktopRuntimeProcessMonitorSession[];
}

type DesktopRuntimeProcessMonitorRequest = {
  readonly version: 1;
  readonly requestId: string;
  readonly owner: DesktopRuntimeProcessMonitorOwner;
  readonly action: { readonly kind: "refresh" } | {
    readonly kind: "terminate";
    readonly backendGeneration: string;
    readonly process: DesktopRuntimeProcessMonitorProcess;
  };
};

type DesktopRuntimeProcessMonitorResponse = {
  readonly version: 1;
  readonly requestId: string;
  readonly owner: DesktopRuntimeProcessMonitorOwner;
  readonly result:
    | ({ readonly kind: "snapshot" } & DesktopRuntimeProcessMonitorSnapshot)
    | { readonly kind: "terminated" }
    | { readonly kind: "error"; readonly message: string };
};

interface JokoDesktopAwayGuardState {
  readonly available: boolean;
  readonly enabled: boolean;
  readonly delaySeconds: 30 | 60 | 120 | 300 | null;
  readonly appearance?: "default" | "black" | "custom";
  readonly customImageDataUrl?: string;
  readonly permission: "granted" | "missing" | "unknown";
  readonly permissionAppPath?: string;
  readonly backgroundFailure?: "permission" | "unavailable";
}

interface JokoDesktopApi {
  readonly reviewBrowserHost?: (serverId: string, reviewId: string) => Promise<void>;
  readonly codeHostLogin?: JokoDesktopCodeHostLogin;
  readonly extensionForms?: {
    watch(serverId: string, nonce: string, receive: (bytes: Uint8Array) => void): Promise<void>;
    close(nonce: string): Promise<void>;
    answer(nonce: string, bytes: Uint8Array): Promise<boolean>;
  };
  readonly localAgents?: {
    list(): Promise<{ readonly origin: string; readonly applications: import("@joko/contracts").ListDesktopLocalAgentsResponse }>;
    review(requestId: string, present: (request: import("@joko/contracts").DesktopLocalAgentAccessRequest,
      origin: string) => Promise<Pick<import("@joko/contracts").DecideDesktopLocalAgentAccessRequest,
        "decision" | "createVisibleSessions"> | undefined>): Promise<void>;
    setVisibleSessions(grantId: string, enabled: boolean): Promise<void>;
    revoke(grantId: string): Promise<void>;
  };
  readonly voiceConversation?: { control(serverId: string, bytes: Uint8Array): Promise<Uint8Array> };
  readonly productFeedback?: { manage(serverId: string, bytes: Uint8Array): Promise<Uint8Array> };
  readonly providerSharing?: {
    exportRoster(profileId: string, serverId: string, requestId: string, shareId: string): Promise<boolean>;
    cancelRoster(requestId: string): Promise<void>;
    receivedNotes(profileId: string, serverId: string, bytes: Uint8Array): Promise<Uint8Array>;
  };
  readonly prepareDeviceSshIdentity?: (bytes: Uint8Array) => Promise<Uint8Array>;
  readonly deviceSshAccess?: (bytes?: Uint8Array) => Promise<Uint8Array>;
  readonly deviceTerminalSettings?: (bytes?: Uint8Array) => Promise<Uint8Array>;
  readonly linkspan?: {
    readonly backends: readonly ('iroh' | 'tailcat')[];
    request(kind: 'iroh' | 'tailcat' | 'http-connect', message: import('@jokoagent/linkspan-core/stream').StreamBridgeRequest): Promise<{ readonly success: true; readonly value?: unknown } | { readonly success: false; readonly code: import('@jokoagent/linkspan-core').LinkspanErrorCode }>;
  };
  readonly menuBar?: {
    get(): Promise<import("@joko/contracts").MenubarState>;
    setEnabled(enabled: boolean): Promise<import("@joko/contracts").MenubarState>;
    publish(snapshot: import("@joko/contracts").DesktopMenubarSnapshot): Promise<void>;
    onAction(listener: (action: import("@joko/contracts").DesktopMenubarAction) => void): () => void;
    onSettings(listener: (settings: import("@joko/contracts").MenubarSettings) => void): () => void;
  };
  readonly setupAppearance?: import("@joko/contracts").DesktopAppearanceBridge;
  readonly loginItem?: {
    get(): Promise<JokoDesktopLoginItemState>;
    set(enabled: boolean): Promise<JokoDesktopLoginItemState>;
  };
  readonly extensionOAuth?: {
    authorize(owner: { readonly profileId: string; readonly serverId: string; readonly origin: string; readonly endpointPublicKey?: string; readonly transportKind?: 'https' | 'iroh' | 'tailcat' | 'webrtc' | 'http-connect' }, bytes: Uint8Array): Promise<Uint8Array>;
    cancel(owner: { readonly profileId: string; readonly serverId: string; readonly origin: string; readonly endpointPublicKey?: string; readonly transportKind?: 'https' | 'iroh' | 'tailcat' | 'webrtc' | 'http-connect' }, flowId: string): Promise<void>;
  };
  readonly mcpApps?: { operate(owner: { readonly profileId: string; readonly serverId: string; readonly origin: string; readonly endpointPublicKey?: string; readonly transportKind?: 'https' | 'iroh' | 'tailcat' | 'webrtc' | 'http-connect' }, bytes: Uint8Array): Promise<Uint8Array> };
  readonly platform: string;
  /** OS-preferred locale captured by the trusted Desktop preload for this app start. */
  readonly preferredSystemLocale: "en" | "zh-CN";
  readonly capabilities: readonly JokoDesktopCapability[];
  readonly sessionHistory?: {
    onNavigate(listener: (direction: -1 | 1) => void): () => void;
  };
  readonly sessionSwipe?: {
    onPhase(listener: (phase: "begin" | "end" | "cancel") => void): () => void;
  };
  readonly regionCapture?: {
    configure(owner: string | null, accelerator: string | null): Promise<boolean>;
    start(): Promise<void>;
    startForDraft?(owner: string, draftKey: string): Promise<boolean>;
    onAttachment(listener: (attachment: { id: string; owner: string; name: string; bytes: Uint8Array; draftKey?: string;
      action: "attach" | "ask" | "translate" | "explain" | "extract"; language: string }) => void): () => void;
  };
  readonly awayGuard?: {
    get(): Promise<JokoDesktopAwayGuardState>;
    setEnabled(enabled: boolean): Promise<JokoDesktopAwayGuardState>;
    setDelay(delaySeconds: 30 | 60 | 120 | 300 | null): Promise<JokoDesktopAwayGuardState>;
    setAppearance?(appearance: "default" | "black" | "custom"): Promise<JokoDesktopAwayGuardState>;
    chooseImage?(): Promise<JokoDesktopAwayGuardState | "invalidImage">;
    clearImage?(): Promise<JokoDesktopAwayGuardState>;
    preview?(): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: "permission" | "unavailable" | "checkFailed" }>;
    configureShortcut?(accelerator: string | null): Promise<boolean>;
    onChanged(listener: (state: JokoDesktopAwayGuardState) => void): () => void;
  };
  readonly wallpaper?: {
    get(): Promise<JokoDesktopWallpaperSettings>;
    set(change: JokoDesktopWallpaperSettingsChange): Promise<JokoDesktopWallpaperSettings>;
    import(expectedRevision: number): Promise<JokoDesktopWallpaperImportResult>;
    playlist(expectedRevision: number, action: import("@joko/contracts").WallpaperPlaylistAction): Promise<JokoDesktopWallpaperImportResult>;
    remove(expectedRevision: number): Promise<JokoDesktopWallpaperSettings>;
    reset(expectedRevision: number): Promise<JokoDesktopWallpaperSettings>;
    onChanged(listener: (settings: JokoDesktopWallpaperSettings) => void): () => void;
  };
  readonly appInfo: {
    get(): Promise<JokoDesktopAppInfo>;
  };
  readonly window: {
    readonly startupTheme?: "dark" | "light" | "system";
    readonly mirrorTheme?: (theme: "dark" | "light" | "system") => Promise<void>;
    minimize(): Promise<void>;
    toggleMaximize(): Promise<boolean>;
    toggleFullscreen(): Promise<boolean>;
    pluginVisibility?(command: { visible?: boolean; windowControls?: boolean }): Promise<boolean>;
    setZoomFactor(zoomFactor: number): Promise<void>;
    close(): Promise<void>;
  };
  readonly sessionWindows: {
    open(owner: {
      readonly profileId: string;
      readonly sessionId: string;
      readonly messageEventId?: string;
      readonly messageId?: string;
    }): Promise<{ readonly opened: true }>;
    getOwner(): Promise<{
      readonly profileId: string;
      readonly sessionId: string;
      readonly draftSlot: number;
      readonly messageEventId?: string;
      readonly messageId?: string;
    }>;
    openPartner(owner: JokoDesktopPartnerWindowOwner): Promise<{ readonly opened: true }>;
    getPartnerOwner(): Promise<JokoDesktopPartnerWindowOwner>;
    onPartnerMessage(listener: () => void): () => void;
    beginDragPreview(request: JokoDesktopSessionDragPreviewRequest): Promise<boolean>;
    endDragPreview(gestureId: string): Promise<boolean>;
    openIfDroppedOutside(gestureId: string): Promise<
      { readonly opened: boolean }
    >;
  };
  readonly runtimeProcessMonitor: {
    sampleDesktop(): Promise<DesktopRuntimeProcessSample>;
    open(owner: DesktopRuntimeProcessMonitorOwner): Promise<{ readonly version: 1; readonly focusedExisting: boolean }>;
    retire(owner: DesktopRuntimeProcessMonitorOwner): Promise<void>;
    onRequest(listener: (request: DesktopRuntimeProcessMonitorRequest) => void): () => void;
    respond(response: DesktopRuntimeProcessMonitorResponse): Promise<void>;
  };
  readonly inputHandoff?: {
    bringToFront(requestId: string, revision: number, digest: string): Promise<boolean>;
  };
  readonly remoteDesktopViewer?: {
    bind(owner: import("@joko/contracts").DesktopRemoteDesktopViewerOwner): Promise<void>;
    retire(owner: import("@joko/contracts").DesktopRemoteDesktopViewerOwner): Promise<void>;
    open(owner: import("@joko/contracts").DesktopRemoteDesktopViewerOwner,
      target: import("@joko/contracts").DesktopRemoteDesktopViewerTarget): Promise<{ readonly focusedExisting: boolean }>;
  };
  readonly layout: {
    setInspectorWidth?(cssPixels: number, scope?: "default" | "partner" | "group"): Promise<void>;
    reset(): Promise<void>;
    onReset(listener: () => void): () => void;
  };
  readonly mainWindowClose: {
    get(): Promise<JokoDesktopMainWindowCloseSettings>;
    set(change: { readonly behavior: JokoDesktopMainWindowCloseSettings["behavior"]; readonly expectedRevision: number }): Promise<JokoDesktopMainWindowCloseSettings>;
    onChanged(listener: (settings: JokoDesktopMainWindowCloseSettings) => void): () => void;
  };
  readonly extensionWindows: {
    open(owner: { readonly extensionId: string; readonly profileId: string; readonly serverId: string }): Promise<{ readonly focusedExisting: boolean }>;
  };
  readonly extensionLibraries: {
    pickLocation(): Promise<{ readonly cancelled: true } | { readonly cancelled: false; readonly path: string }>;
    reveal(request: { readonly extensionId: string; readonly root: string; readonly path: string }): Promise<boolean>;
    beginSave(request: { readonly extensionId: string; readonly name: string }): Promise<
      { readonly cancelled: true } | { readonly cancelled: false; readonly ticketId: string }
    >;
    commitSave(request: {
      readonly extensionId: string;
      readonly ticketId: string;
      readonly totalBytes: number;
      readonly localRoot?: string;
    }, source: {
      readonly read: (offset: number, length: number) => Promise<Uint8Array>;
      readonly verify: () => Promise<void>;
    }): Promise<number>;
    cancelSave(ticketId: string): Promise<void>;
    clipboardWrite(request: { readonly extensionId: string; readonly bytes: Uint8Array }): Promise<number>;
  };
  readonly projects: {
    pickDirectory(request: { readonly profileId: string; readonly deviceId: string; readonly serverId: string; readonly origin: string; readonly endpointPublicKey?: string }): Promise<
      { readonly cancelled: true } | { readonly cancelled: false; readonly path: string }
    >;
  };
  readonly windowInteraction: {
    get(): Promise<{ readonly swallowActivationClick: boolean }>;
    setSwallowActivationClick(enabled: boolean): Promise<{ readonly swallowActivationClick: boolean }>;
    onChanged(listener: (settings: { readonly swallowActivationClick: boolean }) => void): () => void;
  };
  readonly pageSearch: {
    start(request: {
      readonly text: string;
      readonly forward: boolean;
      readonly findNext: boolean;
      readonly requestToken: number;
    }): Promise<number>;
    stop(action: "clearSelection" | "keepSelection" | "activateSelection"): Promise<void>;
    onResult(listener: (result: {
      readonly requestId: number;
      readonly requestToken: number;
      readonly matches: number;
      readonly activeMatchOrdinal: number;
      readonly finalUpdate: boolean;
    }) => void): () => void;
  };
  readonly applicationMenu: {
    configure(patch: {
      readonly shortcutRecording?: boolean;
      readonly newSessionAccelerator?: string | null;
      readonly openSettingsAccelerator?: string | null;
      readonly toggleSidebarAccelerator?: string | null;
    }): Promise<void>;
    onCommand(listener: (command: "open-about" | "open-help" | "new-session" | "open-settings" | "open-task-status-settings" | "check-for-updates" | "toggle-sidebar" | "zoom-reset" | "zoom-in" | "zoom-out") => void): () => void;
  };
  readonly inspectorWindow: {
    activate(occurrence?: string): Promise<boolean>;
    onClosed(listener: (event: { readonly occurrence: string; readonly reason: "user" | "child-failure" }) => void): () => void;
  };
  readonly selectionContextMenu: {
    setLocale(locale: "en" | "zh-CN" | "en-XA"): Promise<void>;
    onAddToChat(listener: () => void): () => void;
  };
  setTrayIcon(dataUrl: string): Promise<void>;
  notify(value: {
    readonly title: string;
    readonly body: string;
    readonly iconJpeg?: Uint8Array;
    readonly navigation?: { readonly kind: "session"; readonly profileId: string; readonly sessionId: string }
      | import("@joko/contracts").PartnerNetworkAlertDestination
      | { readonly kind: "nativeTask"; readonly sessionId: string; readonly entryToken: string }
      | { readonly kind: "settings"; readonly section: "automation"; readonly driver: JokoDesktopDriverNotice };
  }): Promise<void>;
  readonly attention: {
    mark(key: JokoDesktopAttentionKey): Promise<void>;
    clear(key: JokoDesktopAttentionKey): Promise<void>;
  };
  readonly nativeTaskStatus: {
    getSettings(): Promise<JokoDesktopNativeTaskStatusSettings>;
    setSettings(settings: JokoDesktopNativeTaskStatusSettings): Promise<JokoDesktopNativeTaskStatusSettings>;
    getDisplays(): Promise<readonly JokoDesktopNativeTaskStatusDisplay[]>;
    previewSound(sound: JokoDesktopNativeTaskStatusSoundChoice): Promise<void>;
    selectSoundFile(): Promise<{ readonly path: string | null; readonly name: string | null }>;
    publish(snapshot: JokoDesktopNativeTaskStatusSnapshot): Promise<void>;
    focusTask(sessionId: string, partnerId?: string, token?: string): Promise<boolean>;
    focusGroup(target: JokoDesktopPartnerWindowOwner): Promise<boolean>;
    publishGroups(groups: readonly import("@joko/contracts").NativeTaskStatusGroup[]): Promise<boolean>;
    setVisibleSessions(sessionIds: readonly string[]): Promise<void>;
    onProjectionRequested?(listener: (refresh: boolean) => void): () => void;
    acknowledgeFocus?(sessionId: string, entryToken: string): Promise<void>;
    finishCompletion?(sessionId: string, entryToken: string, accepted: boolean): Promise<void>;
    onAction(listener: (action: JokoDesktopNativeTaskStatusAction) => void): () => void;
    onSettingsChanged(listener: (settings: JokoDesktopNativeTaskStatusSettings) => void): () => void;
  };
  readonly power: {
    getKeepAwake(): Promise<{ readonly enabled: boolean }>;
    setKeepAwake(enabled: boolean): Promise<{ readonly enabled: boolean }>;
    onKeepAwakeChanged(listener: (settings: { readonly enabled: boolean }) => void): () => void;
  };
  readonly modelCatalog: {
    onRefreshLifecycle(listener: (
      hint: "system-resume" | "screen-unlock" | "meaningful-foreground"
    ) => void): () => void;
  };
  readonly voiceSpeaker?: import("@joko/contracts").DesktopSpeakerApi;
  readonly localAsr?: import("@joko/contracts").DesktopLocalAsrApi;
  readonly performanceRecording?: {
    run(command: "state" | "start" | "stop" | "reveal" | "retire", profileId: string): Promise<"idle" | "recording" | "busy" | "ready">;
    onOpen(listener: () => void): () => void;
  };
  readonly previewProjectConfiguration?: (profileId: string, ...args: Parameters<import("./project-configuration-conversion.js").ProjectConversionPlanner>) =>
    ReturnType<import("./project-configuration-conversion.js").ProjectConversionPlanner>;
  readonly microphone: {
    getPermission(): Promise<{ readonly status: "granted" | "denied" | "prompt" | "unknown" }>;
    openSettings(): Promise<boolean>;
    onRelease(listener: (reason: "system-suspend" | "screen-lock") => void): () => void;
  };
  readonly globalVoice: {
    readonly wayland?: {
      read(): Promise<JokoWaylandVoiceStatus | undefined>;
      configure(): Promise<"configured" | "opened" | "cancelled" | "failed">;
      subscribe(listener: (status: JokoWaylandVoiceStatus) => void): () => void;
    };
    setShortcut(preference: JokoDesktopGlobalVoiceShortcut | "disabled"): Promise<
      { readonly accepted: true; readonly activation: "hold" | "toggle" }
      | { readonly accepted: false; readonly reason: "unsupported" | "in-use" | "permission" }
    >;
    startShortcutCapture(): Promise<boolean>;
    stopShortcutCapture(): Promise<void>;
    onShortcutCaptureKeys(listener: (keys: readonly string[]) => void): () => void;
    onShortcutRecoveryFailed(listener: () => void): () => void;
    onShortcutRecovered(listener: () => void): () => void;
    consumeShortcutRecoveryFailure(): Promise<{ readonly failed: boolean }>;
    setMuteSystemAudio(enabled: boolean): Promise<void>;
    publishStatus(status: JokoDesktopGlobalVoiceStatus): Promise<void>;
    commit(request: { readonly generation: JokoDesktopGlobalVoiceGeneration; readonly text: string }): Promise<boolean>;
    getAccessibility(): Promise<{ readonly status: "granted" | "denied" | "not-required" | "unknown" }>;
    openAccessibility(): Promise<boolean>;
    getInputMonitoring(): Promise<{ readonly status: "granted" | "denied" | "not-required" | "unknown" }>;
    openInputMonitoring(): Promise<boolean>;
    onCommand(listener: (command: JokoDesktopGlobalVoiceCommand) => void): () => void;
  };
  readonly dedicatedHardware: import("./dedicated-hardware.js").DedicatedHardwareBridge;
  readonly nativeGamepad?: import("./native-gamepad.js").NativeGamepadBridge;
  chooseFiles(): Promise<readonly JokoDesktopFile[]>;
  choosePortableSessionFile(): Promise<JokoDesktopFile | undefined>;
  readonly portableSessionSave: {
    choose(requestId: string, title: string): Promise<boolean>;
    commit(requestId: string, bytes: Uint8Array): Promise<boolean>;
    cancel(requestId: string): Promise<void>;
  };
  readonly deepLinks: {
    takePending(): Promise<JokoDesktopDeepLinkDelivery | undefined>;
    acknowledge(acknowledgement: JokoDesktopDeepLinkAcknowledgement): Promise<boolean>;
    onNavigate(listener: (delivery: JokoDesktopDeepLinkDelivery) => void): () => void;
  };
  readonly taskSharingInvitations?: {
    subscribe(listener: (invitation: string) => void): () => void;
  };
  saveFile(file: JokoDesktopFile): Promise<boolean>;
  saveWorkspaceDirectory?(request: { readonly requestId: string; readonly directoryName: string; readonly bytes: Uint8Array }): Promise<boolean>;
  cancelWorkspaceDirectoryDownload?(requestId: string): Promise<void>;
  copyFile(request: { readonly requestId: string; readonly file: JokoDesktopFile }): Promise<JokoDesktopCopyFileResult>;
  cancelFileCopy(requestId: string): Promise<void>;
  openFile(request: { readonly requestId: string; readonly file: JokoDesktopFile }): Promise<JokoDesktopOpenFileResult>;
  readonly partnerNetworkHtml?: import("@joko/contracts").PartnerNetworkHtmlPreview;
  thumbnailDraftFile?(file: { readonly name: string; readonly bytes: Uint8Array }): Promise<string | undefined>;
  cancelFileOpen(requestId: string): Promise<void>;
  listOpenWithApps(request: { readonly listOccurrence: string; readonly name: string }): Promise<JokoDesktopListOpenWithAppsResult>;
  retireOpenWithApps(listOccurrence: string): Promise<void>;
  openFileWithApp(request: {
    readonly requestId: string;
    readonly listOccurrence: string;
    readonly appId: string;
    readonly file: JokoDesktopFile;
  }): Promise<JokoDesktopOpenFileResult>;
  revealArtifactSource(request: {
    readonly requestId: string;
    readonly profileId: string;
    readonly serverId: string;
    readonly sessionId: string;
    readonly artifactId: string;
  }): Promise<JokoDesktopRevealArtifactSourceResult>;
  cancelArtifactSourceReveal(requestId: string): Promise<void>;
  openWorkspaceFileSource?(request: JokoDesktopWorkspaceFileSourceRequest): Promise<JokoDesktopWorkspaceFileSourceResult>;
  cancelWorkspaceFileSource?(requestId: string): Promise<void>;
  readonly discovery: {
    scan(): Promise<readonly JokoDesktopDiscoveredNode[]>;
  };
  readonly managedOrchestrator: {
    getConnection(): Promise<JokoDesktopManagedOrchestratorConnection | undefined>;
    getStatus(): Promise<JokoDesktopManagedOrchestratorStatus>;
    onDatabaseCorrupted?(callback: () => void): () => void;
    retry(): Promise<JokoDesktopManagedOrchestratorStatus>;
    adoptConnection(connection: JokoDesktopManagedOrchestratorConnection): Promise<JokoDesktopManagedOrchestratorStatus>;
    completeLogout(): Promise<JokoDesktopManagedOrchestratorStatus>;
  };
  readonly remoteDesktop: import("@joko/contracts").DesktopRemoteDesktopApi;
  readonly credentials: {
    get(profileId: string): Promise<string | undefined>;
    set(profileId: string, secret: string): Promise<void>;
    delete(profileId: string): Promise<void>;
  };
  openExternal(url: string): Promise<void>;
  checkForUpdates(): Promise<JokoDesktopUpdateCheckResult>;
  readonly updates: {
    getStatus(): Promise<JokoDesktopUpdateStatus>;
    check(): Promise<JokoDesktopUpdateCheckResult>;
    relaunch(options: { readonly allowBusy: boolean; readonly expectedVersion: string }): Promise<JokoDesktopUpdateRelaunchResult>;
    relaunchStartup(): Promise<JokoDesktopUpdateRelaunchResult>;
    retryStartup(): Promise<JokoDesktopUpdateCheckResult>;
    onStatus(listener: (status: JokoDesktopUpdateStatus) => void): () => void;
    getAutoRelaunchSettings(): Promise<JokoDesktopAutoRelaunchSettings>;
    setAutoRelaunchOnIdle(enabled: boolean): Promise<JokoDesktopAutoRelaunchSettings>;
    resetAutoRelaunchSettings(): Promise<JokoDesktopAutoRelaunchSettings>;
    onAutoRelaunchSettings(listener: (settings: JokoDesktopAutoRelaunchSettings) => void): () => void;
    getChannelSettings(): Promise<JokoDesktopUpdateChannelSettings>;
    setBetaChannelEnabled(enabled: boolean): Promise<JokoDesktopUpdateChannelSettings>;
    resetChannelSettings(): Promise<JokoDesktopUpdateChannelSettings>;
    probeBetaChannel(): Promise<{ readonly available: boolean }>;
    relaunchForChannelChange(options: { readonly allowBusy: boolean }): Promise<JokoDesktopUpdateRelaunchResult>;
    onChannelSettings(listener: (settings: JokoDesktopUpdateChannelSettings) => void): () => void;
  };
}

interface JokoInspectorDesktopApi {
  readonly platform: string;
  readonly window: {
    identity(): Promise<string>;
    onCloseRequested?(listener: () => void): () => void;
    ready(): Promise<void>;
    minimize(): Promise<void>;
    toggleMaximize(): Promise<boolean>;
    close(kind: "user" | "passive"): Promise<void>;
  };
  readonly selectionContextMenu: {
    onAddToChat(listener: () => void): () => void;
  };
}

interface JokoVoiceOverlayApi {
  getStatus(): Promise<JokoDesktopGlobalVoiceStatus>;
  onStatus(listener: (status: JokoDesktopGlobalVoiceStatus) => void): () => void;
  getLocale(): Promise<"en" | "zh-CN" | "en-XA">;
  onLocale(listener: (locale: "en" | "zh-CN" | "en-XA") => void): () => void;
  cancel(): Promise<void>;
  retry(): Promise<void>;
}

interface JokoRuntimeProcessDiagnosticsApi {
  readonly version: 1;
  readonly platform: string;
  readonly window: {
    minimize(): Promise<void>;
    toggleMaximize(): Promise<boolean>;
    setZoomFactor(zoomFactor: number): Promise<void>;
    close(): Promise<void>;
  };
  getOwner(): Promise<DesktopRuntimeProcessMonitorOwner>;
  sampleDesktop(): Promise<DesktopRuntimeProcessSample>;
  request(request: DesktopRuntimeProcessMonitorRequest): Promise<void>;
  onResponse(listener: (response: DesktopRuntimeProcessMonitorResponse) => void): () => void;
  onRetired(listener: () => void): () => void;
}

interface Window {
  readonly jokoRemoteDesktopViewer?: import("@joko/contracts").DesktopRemoteDesktopViewerApi;
  readonly jokoDesktop?: JokoDesktopApi;
  readonly jokoInspectorDesktop?: JokoInspectorDesktopApi;
  readonly jokoVoiceOverlay?: JokoVoiceOverlayApi;
  readonly jokoRuntimeProcessDiagnostics?: JokoRuntimeProcessDiagnosticsApi;
}
