// @vitest-environment jsdom
import { act, cloneElement, createElement, forwardRef, isValidElement, useImperativeHandle, useRef, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import { AuthenticationState, CapabilitySupport, CodeHostPullRequestProjectionSchema, EventCursorSchema, EventIdentitySchema, EventPayloadSchema, EventSchema, FileKind, FileRevisionSchema, InteractionKind, InteractionSchema, InteractionState, McpAppNativeOperation, McpAppNativeServiceOperateResponseSchema, McpAppOperation, McpAppServiceOperateResponseSchema,
  MessageRole, ModelKeySchema, ModelSelectionSchema, ModelSourceKind, NativeMessageIdentitySchema, NativeSessionBindingSchema, PartnerSessionTaskStatus, PiMessageLifecycleKind, PlanReviewDecisionKind, ProviderAccountUsageSnapshotSchema, ProviderDescriptorSchema, QueueInputDispatchOutcome, QueueItemSchema, QueueItemState, QueueSourceKind,
  QueueDeliveryMode, RetryState, RunState, RuntimeCommandInputMode, RuntimeCommandSource, ResourceKind, SessionSchema, SessionState, SnapshotSchema, WorkspaceEntrySchema, capabilityNames } from "@joko/contracts";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MobileComposerDraftStore } from "./composer-draft-store";
import { mobileComposerInput, plainTextMobileComposerDraft, replaceMobileComposerRange, type MobileComposerDraft } from "./mobile-composer-document";
import type { MobileComposerRichInput } from "./MobileComposerRichInput";
import type { MobileRuntimeCommandPalette } from "./MobileRuntimeCommandPalette";
import type { MobileClient, MobileState, MobileTaskSendObserver } from "./mobile-client";
import type { MobileTaskOutboxRecord } from "./mobile-task-outbox";
import { mobileMessage } from "./mobile-messages";
import type { MobilePartnerDirectoryProfile } from "./mobile-partner-directory";
import type { MobileObjectiveApi } from "./mobile-objective";
import type { MobileCollaborationApi } from "./mobile-collaboration";
import { PermissionMode, RuntimeHandoffInspectionSchema } from "@joko/contracts";
import { ExtensionLiveScreenLeaseSchema, ExtensionLiveScreenSchema, WatchExtensionLiveScreenResponseSchema } from "@joko/contracts";
import type { MobileTaskLiveScreenSource } from "./mobile-extension-live-screens";
import type { MobileObjectiveSheetProps } from "./MobileObjectiveSheet";
import type { MobileTaskHeader } from "./MobileTaskHeader";
import type { MobileContextSheet } from "./MobileContextSheet";
import type { MobileConversationSearchSheet } from "./MobileConversationSearchSheet";
import type { MobileMcpAppApi } from "./mobile-mcp-app-api";
import { projectMobileHomeSearchMessageFocus, type MobileNativeIntentMessageFocus } from "./mobile-native-intent";
import type { MobileSheetActionItem } from "./MobileActionSheet";
import type { MobileMessageActionId } from "./task-actions";
import type { MobileProviderUsageTransport } from "./mobile-account-usage";
import { MobileInteractionDraftStore, mobileInteractionDraftIdentity } from "./interaction-draft-store";
import { MobileMessageFocus } from "./mobile-message-focus";
import { pendingMobileInteractions } from "./mobile-interactions";
import type { MobileInteractionSheet } from "./MobileInteractionSheet";
import { MobileFilesPreferenceStore } from "./mobile-files-preferences";
import { emptyMobileFilesState, type MobileFilePreview, type MobileFilesComposerSource } from "./workspace-files";

type TimelineVisibility = (event: { viewableItems: { item: unknown; isViewable: boolean }[] }) => void;
type TimelineScrollFailure = (event: { index: number; averageItemLength: number }) => void;
type TimelineScrollSample = { nativeEvent: { contentOffset: { y: number }; contentSize: { height: number }; layoutMeasurement: { height: number } } };
type TimelineScrollHandlers = {
  maintainVisibleContentPosition?: { minIndexForVisible: number };
  onScroll?: (event: TimelineScrollSample) => void;
  onScrollBeginDrag?: (event?: TimelineScrollSample) => void;
  onScrollEndDrag?: (event: TimelineScrollSample) => void;
  onMomentumScrollBegin?: () => void;
  onMomentumScrollEnd?: (event: TimelineScrollSample) => void;
  onContentSizeChange?: (width: number, height: number) => void;
  onScrollToIndexFailed?: TimelineScrollFailure;
};
let timelineList: ({ data: readonly unknown[]; instance: object; onViewableItemsChanged: TimelineVisibility;
  measureRow: (index: number, height: number) => void } & TimelineScrollHandlers) | undefined;
const scrollTimelineToIndex = vi.fn<(options: { index: number; animated: boolean; viewPosition?: number; viewOffset?: number }) => void>();
const scrollTimelineToOffset = vi.fn();
const scrollTimelineToEnd = vi.fn();
type NativeAppStatus = "active" | "inactive" | "background";
const appStateListeners = new Set<(status: NativeAppStatus) => void>();
const nativeAppState = {
  currentState: "active" as NativeAppStatus,
  addEventListener: (_type: string, listener: (status: NativeAppStatus) => void) => {
    appStateListeners.add(listener);
    return { remove: () => { appStateListeners.delete(listener); } };
  }
};
let sendFollowSourceKey: string | undefined;
let filesToolbar: { onQueryChange(value: string): void } | undefined;
let sendFollowPresentationKey: string | undefined;
let ordinaryTimelineTransportKey: string | undefined;
let receiveAppMessage: ((event: { nativeEvent: { data: string } }) => void) | undefined;
let appBridgeKey = "";
let MobileMcpAppViewsProvider: typeof import("./MobileMcpAppViews").MobileMcpAppViewsProvider;
const openSystemLink = vi.fn(async (_url: string) => {});
const showAlert = vi.fn<(_title: string, _message?: string, _buttons?: readonly { text?: string; style?: string; onPress?: () => void }[]) => void>();
const writeClipboard = vi.fn(async (_text: string) => true);

let input: ComponentProps<typeof MobileComposerRichInput>;
let palette: ComponentProps<typeof MobileRuntimeCommandPalette>;
let header: ComponentProps<typeof MobileTaskHeader>;
let contextSheet: ComponentProps<typeof MobileContextSheet>;
let conversationSearch: ComponentProps<typeof MobileConversationSearchSheet>;
let taskMessageActions: { items: readonly MobileSheetActionItem<MobileMessageActionId>[]; onAction: (action: MobileMessageActionId) => void } | undefined;
let interactionSheet: ComponentProps<typeof MobileInteractionSheet>;
let objectiveSheet: MobileObjectiveSheetProps;
let activeObjectiveApi: MobileObjectiveApi | undefined;
let activeCollaborationApi: MobileCollaborationApi | undefined;
let activeInputHandoffApi: import("./mobile-input-handoff").MobileInputHandoffApi | undefined;
const openInputWindow = vi.fn();
let inputWindowAction: ((target: import("./mobile-input-handoff").MobileInputHandoffWindow) => void) | undefined;
let pluginScreenSource: MobileTaskLiveScreenSource | undefined;
let notifyPresentation: ((status: string) => void) | undefined;
let providerUsage: MobileProviderUsageTransport | undefined;
let taskRole: "ordinary" | "lead" | "worker" | undefined = "ordinary";
let root: Root;
let host: HTMLDivElement;
let TaskScreen: typeof import("./App").TaskScreen;
let FilesScreen: typeof import("./App").FilesScreen;
const identity = { profileId: "profile", sessionId: "session" };
const values = new Map<string, string>();
const drafts = new MobileComposerDraftStore({
  getItem: async (key) => values.get(key) ?? null,
  setItem: async (key, value) => { values.set(key, value); },
  removeItem: async (key) => { values.delete(key); }
});
const interactionDrafts = new MobileInteractionDraftStore(drafts.driver);
const runtime = { authorityKey: "authority", surfaceOwnerKey: "runtime-owner", sessionId: "session", backendId: "backend", targetId: "target", runtimeGeneration: "7", resourceMentions: true };
const command = { commandId: "skill-analysis", name: "analysis", description: "Analyze", source: RuntimeCommandSource.SKILL,
  resourceId: "opaque-skill", inputMode: RuntimeCommandInputMode.RESOURCE_MENTION };
const catalog = { surfaceOwnerKey: runtime.surfaceOwnerKey, sessionId: "session", runtimeGeneration: "7", items: [command] };
const resource = { kind: "resource" as const, resourceId: "opaque-skill", displayText: "Native catalog display", resourceKind: ResourceKind.SKILL,
  discoveredRevision: "content-sha", resourceVersion: "11", runtimeGeneration: "7" };
let current = true;
let sideChatAvailable = false;
const appControls = { ...runtime, surfaceOwnerKey: "app-owner", session: create(SessionSchema, { sessionId: "session" }),
  policy: { help: true as const, jumpSession: true as const, userShell: false, sessionReset: false, review: false }, jumpSessionIds: ["session"] };
const resolveResource = vi.fn(async () => resource);
const send = vi.fn(async (_draft: MobileComposerDraft, _observer?: MobileTaskSendObserver) => true);
const openSideChat = vi.fn<MobileClient["openSideChat"]>();
const executeTaskAppCommand = vi.fn<MobileClient["executeTaskAppCommand"]>();
const select = vi.fn(async (_sessionId: string) => {});
const stopTaskTurn = vi.fn(async (_authorityKey: string, _current: () => boolean) => true);
let stopControl: { authorityKey: string; pending: boolean } | undefined;
const loadEarlier = vi.fn(async () => undefined);
const loadNewer = vi.fn(async (_signal: AbortSignal) => {});
const retryOutbox = vi.fn(async (_id: string) => undefined);
const cancelOutbox = vi.fn(async (_record: MobileTaskOutboxRecord) => undefined);
const shareFilesItem = vi.fn<MobileClient["shareFilesItem"]>();
const openFilesPreviewPager = vi.fn<MobileClient["openFilesPreviewPager"]>();
let retainedOutbox: readonly MobileTaskOutboxRecord[] = [];
let outboxOwnerCurrent = true;
let sharedQueue: readonly import("@joko/contracts").QueueItem[] = [];
const retryQueueItem = vi.fn(async (_item: import("@joko/contracts").QueueItem) => true);
const setQueueItemHold = vi.fn(async (_item: import("@joko/contracts").QueueItem, _held: boolean) => true);
let retainedDraftEditable = false;
const returnToLatest = vi.fn(() => {
  renderedState = { ...renderedState, window: undefined, windowHasNewer: false, before: undefined, historyEnd: false };
});
const empty = Object.freeze([]);
let activePartner: MobilePartnerDirectoryProfile | undefined;
let taskReadFailed = false;
const peer: MobilePartnerDirectoryProfile = {
  partnerId: "bea", revision: 3n, profileVersion: 1n, displayName: "Current Bea", description: "", avatar: "nightfall",
  identitySource: "Help", templateId: "general", lifecycle: "active", initializationState: "ready", invitationStage: "ready",
  homeTargetId: "target", canonicalSessionId: "peer-session", usesDirectoryDefaults: true,
  capabilities: { modelChain: [{ backendId: "backend", providerId: "provider", modelId: "model", fastMode: false }], permissionMode: "ask", planMode: false },
  createdAt: 1000, updatedAt: 2000, activity: { partnerId: "bea", unreadReplyCount: 0, artifactCount: 0,
    activeDelegationCount: 0, readThroughCursor: 0n, readUpdatedAt: 0 }
};
const privateDirectory = vi.fn(async () => ({ directory: { revision: 1n, activeCount: 2, archivedCount: 0,
  errorCount: 0, updatedAt: 2000 }, partners: [activePartner!, peer] }));
const openPrivateThread = vi.fn();
const readRuntimeHandoff = vi.fn<MobileClient["readRuntimeHandoff"]>();
const client = new Proxy({
  get state() { return renderedState; },
  taskDraftProfileId: () => renderedState.activeProfileId,
  taskHeaderSourceKey: () => sendFollowSourceKey,
  runtimeHandoffReadOwner: () => sendFollowSourceKey,
  readRuntimeHandoff,
  taskPresentationOwnerKey: () => sendFollowPresentationKey ?? sendFollowSourceKey,
  taskAppCommandControls: () => current ? (sideChatAvailable ? { ...appControls, policy: { ...appControls.policy, sideChat: true as const } } : appControls) : undefined,
  taskSideChatControls: () => sideChatAvailable
    ? { authorityKey: "side-owner", canOpen: true, sourceSessionId: "session", children: [] } : undefined,
  openSideChat, executeTaskAppCommand, select,
  taskRuntimeCommandControls: () => current ? runtime : undefined,
  listTaskRuntimeCommands: vi.fn(async () => catalog),
  resolveTaskRuntimeCommandResource: resolveResource,
  taskQueueItems: () => sharedQueue.filter(item => item.state === QueueItemState.ACCEPTED),
  taskRetryableQueueItems: () => sharedQueue.filter(item => item.state === QueueItemState.FAILED),
  retryQueueItem, setQueueItemHold,
  taskQueueImagePages: () => empty, taskQueueCapabilities: () => ({}),
  taskOutboxItems: () => retainedOutbox, retryTaskOutbox: retryOutbox, cancelTaskOutbox: cancelOutbox,
  taskOutboxOwnerCurrent: () => outboxOwnerCurrent,
  canEditRetainedTaskDraft: () => retainedDraftEditable,
  filesAuthorityKey: () => renderedState.files?.authorityKey,
  openFilesPreviewPager,
  searchFiles: async () => undefined,
  shareFilesItem,
  taskStopControl: () => stopControl, stopTaskTurn,
  taskInteractions: () => pendingMobileInteractions(renderedState.detail, renderedState.selectedId), subscribe: () => () => {},
  taskPendingImagePasteCount: () => 0, taskForeground: () => true,
  taskNativeTreeControls: () => undefined, send, latest: returnToLatest, older: loadEarlier, newer: loadNewer, taskContextControls: () => undefined,
  taskProviderUsageTransport: () => providerUsage,
  taskObjectiveApi: () => current ? activeObjectiveApi : undefined,
  taskCollaborationApi: () => current ? activeCollaborationApi : undefined,
  taskInputHandoffApi: () => current ? activeInputHandoffApi : undefined,
  taskExtensionLiveScreenSource: () => pluginScreenSource,
  taskCatalogMentionControls: () => undefined, taskTimelineRows: () => empty,
  partnerConversationTransport: () => activePartner ? { ownerKey: "private-task", sessionId: "session" }
    : ordinaryTimelineTransportKey && renderedState.status === "connected" ? { ownerKey: ordinaryTimelineTransportKey, sessionId: "session" } : undefined,
  partnerDirectoryTransport: () => activePartner ? { ownerKey: "private-node", list: privateDirectory } : undefined
}, { get: (object, key) => key in object ? object[key as keyof typeof object] : () => undefined });
const session = create(SessionSchema, { sessionId: "session", backendId: "backend", targetId: "target", state: SessionState.IDLE });
const snapshot = create(SnapshotSchema, { sessions: [session] });
const state = { status: "connected", activeProfileId: "profile", selectedId: "session", owner: snapshot, detail: snapshot,
  saved: [], pending: [], older: [], live: [], busy: false, historyBusy: false, historyEnd: true, readReceipts: {} } as unknown as MobileState;
let renderedState = state;
const colors = { background: "#fff", surface: "#fff", ink: "#111", muted: "#666", border: "#ccc", accent: "#f80", negative: "#c00", brandBackground: "#ffe", dark: false };
const surface = ({ children, style }: { children?: ReactNode; style?: unknown }) => createElement("div", { "data-style": JSON.stringify(style) }, children);

beforeAll(async () => {
  vi.doMock("react-native-webview", () => ({ WebView: ({ onMessage }: { onMessage?: typeof receiveAppMessage }) => {
    receiveAppMessage = onMessage;
    return null;
  } }));
  vi.stubGlobal("__DEV__", false);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.doMock("react-native", () => ({
    AppRegistry: { registerHeadlessTask: vi.fn() },
    View: surface, ScrollView: surface, SectionList: surface, Image: surface, ActivityIndicator: surface,
    Text: ({ children, style, accessibilityRole, accessibilityLiveRegion, numberOfLines, ellipsizeMode, selectable }: {
      children?: ReactNode; style?: unknown; accessibilityRole?: string; accessibilityLiveRegion?: "polite" | "assertive";
      numberOfLines?: number; ellipsizeMode?: string; selectable?: boolean;
    }) => createElement("div", { role: accessibilityRole === "alert" ? "alert" : undefined, "aria-live": accessibilityLiveRegion,
      "data-style": JSON.stringify(style), "data-lines": numberOfLines ?? "all", "data-ellipsis": ellipsizeMode,
      "data-selectable": String(selectable === true) }, children),
    FlatList: forwardRef(({ data, renderItem, ListFooterComponent, ListEmptyComponent, onViewableItemsChanged, ...scrollHandlers }: { data?: readonly unknown[];
      ListFooterComponent?: ReactNode; ListEmptyComponent?: ReactNode;
      renderItem?: (value: { item: unknown; index: number }) => ReactNode; onViewableItemsChanged?: TimelineVisibility } & TimelineScrollHandlers, ref) => {
      const instance = useRef({}).current;
      useImperativeHandle(ref, () => ({ scrollToIndex: scrollTimelineToIndex, scrollToOffset: scrollTimelineToOffset, scrollToEnd: scrollTimelineToEnd }), []);
      const items = data?.map((item, index) => renderItem?.({ item, index }));
      if (onViewableItemsChanged) timelineList = { data: data ?? [], instance, onViewableItemsChanged, ...scrollHandlers,
        measureRow: (index, height) => {
          const item = items?.[index];
          if (isValidElement<{ onLayout?: (event: { nativeEvent: { layout: { height: number } } }) => void }>(item)) {
            item.props.onLayout?.({ nativeEvent: { layout: { height } } });
          }
        } };
      return createElement("div", null, items?.length ? items.map((item, index) => createElement("div", { key: index }, item)) : ListEmptyComponent, ListFooterComponent);
    }), TextInput: forwardRef(() => null),
    Modal: ({ visible, children }: { visible?: boolean; children?: ReactNode }) => visible ? createElement("div", { "data-native-modal": true }, children) : null,
    Pressable: ({ children, onPress, disabled, accessibilityLabel }: { children?: ReactNode | ((value: { pressed: boolean }) => ReactNode); onPress?: () => void; disabled?: boolean; accessibilityLabel?: string }) => createElement("button", { onClick: onPress, disabled, "aria-label": accessibilityLabel }, typeof children === "function" ? children({ pressed: false }) : children),
    StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 }, Platform: { OS: "android", select: (value: Record<string, unknown>) => value.android ?? value.default },
    AppState: nativeAppState, BackHandler: { addEventListener: () => ({ remove() {} }) },
    Keyboard: { dismiss() {}, addListener: () => ({ remove() {} }) }, PanResponder: { create: () => ({ panHandlers: {} }) },
    AccessibilityInfo: { announceForAccessibility() {}, setAccessibilityFocus() {}, addEventListener: () => ({ remove() {} }) },
    Linking: { openURL: openSystemLink }, Alert: { alert: showAlert }, findNodeHandle: () => null, useColorScheme: () => "light", useWindowDimensions: () => ({ width: 390, height: 844, scale: 1, fontScale: 1 })
  }));
  vi.doMock("react-native-safe-area-context", () => ({ SafeAreaProvider: surface, SafeAreaView: surface, useSafeAreaInsets: () => ({ top: 0, left: 0, bottom: 0, right: 0 }) }));
  vi.doMock("react-native-svg", () => ({ SvgXml: () => null }));
  vi.doMock("lucide-react-native", () => ({}));
  vi.doMock("expo-status-bar", () => ({ StatusBar: () => null }));
  vi.doMock("expo-constants", () => ({ default: {} }));
  vi.doMock("expo-crypto", () => {
    let nextByte = 0;
    return { randomUUID: () => "selected-occurrence", getRandomBytes: (count: number) => new Uint8Array(count).fill(++nextByte) };
  });
  vi.doMock("expo-clipboard", () => ({ setStringAsync: writeClipboard }));
  vi.doMock("expo-camera", () => ({ CameraView: () => null, useCameraPermissions: () => [undefined, vi.fn()] }));
  for (const name of ["expo-image-picker", "expo-image-manipulator", "expo-image", "expo-sharing", "expo-file-system", "expo-media-library", "expo-audio", "expo-network", "expo-secure-store", "expo-notifications", "expo-application"]) vi.doMock(name, () => new Proxy({}, { get: (_object, key) => key === "then" ? undefined : () => undefined }));
  vi.doMock("expo-modules-core", () => ({ requireNativeModule: () => ({}), requireOptionalNativeModule: () => ({}),
    requireNativeViewManager: (_module: string, name: string) => ({ surfaceId, children }: { surfaceId: string; children?: ReactNode }) =>
      createElement("div", { [name === "AppHost" ? "data-app-host" : "data-app-slot"]: surfaceId }, children),
    NativeModule: class {}, EventEmitter: class {} }));
  vi.doMock("../modules/joko-mcp-app-surface/src/JokoMcpAppSurfaceModule", () => ({ default: { appHostAvailable: true } }));
  vi.doMock("./mobile-mcp-app-document", () => ({ prepareMcpAppNativeDocument: async (_document: unknown, bridgeKey: string) => {
    appBridgeKey = bridgeKey;
    const uri = "http://127.0.0.1:2/proxy.html";
    return { source: { uri }, documentUrls: [uri], resourceUrl: "http://127.0.0.1:1/resource.html", close: async () => {} };
  } }));
  vi.doMock("expo", () => ({ requireOptionalNativeModule: () => null }));
  vi.doMock("./mobile-client", () => ({ MobileClient: class { constructor() { return client; } } }));
  vi.doMock("./storage", () => new Proxy({ mobileComposerDrafts: drafts, mobileInteractionDrafts: interactionDrafts,
    mobileNewTaskDrafts: { flush: async () => {} },
    mobileFilesPreferences: new MobileFilesPreferenceStore(drafts.driver),
    mobileLocalePreferences: { snapshot: { effectiveLocale: "en" } },
    mobileReplyQuotePreferences: { snapshot: { ready: true, visible: true, saving: false, failed: false }, subscribe: () => () => {}, hydrate: async () => {} } }, {
    get: (object, key) => key in object ? object[key as keyof typeof object] : {},
    has: () => true,
    getOwnPropertyDescriptor: () => ({ configurable: true, enumerable: true, value: {} })
  }));
  vi.doMock("./network", () => ({ mobileNetwork: {}, MOBILE_FILE_SHARE_MAXIMUM_BYTES: 256 * 1024 * 1024,
    MOBILE_BLOB_PREVIEW_MAXIMUM_BYTES: 32 * 1024 * 1024, assertWorkspaceFilePreview() {} }));
  const nativeModules = ["native-lan-discovery", "native-notifications", "mobile-media-preview", "mobile-pdf-preview", "mobile-model-preview", "mobile-file-share", "mobile-files-thumbnail-cache", "mobile-incoming-share"];
  for (const name of nativeModules) vi.doMock(`./${name}`, () => new Proxy({}, { get: () => ({}), has: () => true, getOwnPropertyDescriptor: () => ({ configurable: true, enumerable: true, value: {} }) }));
  vi.doMock("./mobile-push-controller", () => ({ MobilePushController: class {} }));
  vi.doMock("./mobile-voice-dictionary-readonly-controller", () => ({ MobileVoiceDictionaryReadOnlyController: class {} }));
  vi.doMock("./MobileComposerRichInput", () => ({
    MobileComposerRichInput: forwardRef((_props: ComponentProps<typeof MobileComposerRichInput>, ref) => {
      input = _props;
      if (ref && typeof ref !== "function") ref.current = { focus() {}, blur() {} } as never;
      return createElement("div", { "data-input": "composer" }, _props.draft.text);
    }), MobileComposerAtomChips: () => null, MobileAttachmentTray: () => null
  }));
  vi.doMock("./MobileRuntimeCommandPalette", () => ({ MobileRuntimeCommandPalette: (_props: ComponentProps<typeof MobileRuntimeCommandPalette>) => { palette = _props; return null; } }));
  vi.doMock("./MobileFilesToolbar", () => ({ MobileFilesToolbar: (props: { onQueryChange(value: string): void }) => { filesToolbar = props; return null; } }));
  vi.doMock("./MobileInputHandoffPanel", () => ({ MobileInputHandoffPanel: (props: {
    api: import("./mobile-input-handoff").MobileInputHandoffApi;
    onOpenWindow: (target: import("./mobile-input-handoff").MobileInputHandoffWindow) => void;
  }) => {
    inputWindowAction = props.onOpenWindow;
    return createElement("div", { "data-input-handoff-owner": props.api.ownerKey }, "Owner input handoff");
  } }));
  vi.doMock("./MobilePluginScreenPresentation", () => ({ MobilePluginScreenPresentation: (props: {
    sample: { leaseId: string }; onPresentation(event: { nativeEvent: { leaseId: string; status: string } }): void;
  }) => {
    notifyPresentation = status => props.onPresentation({ nativeEvent: { leaseId: props.sample.leaseId, status } });
    return createElement("div", { "data-plugin-screen": props.sample.leaseId });
  } }));
  const screens = ["MobileSharedConnectionScreen", "MobileFileTextPreview", "MobileFilesPreviewPager", "MobileTimelineImage", "MobileNativeIntentNotice", "MobilePhotoLibrarySheet", "MobileThinkingCard", "MobileWorkGroupCard", "MobilePlanCard", "MobileAudioMetadataCard", "MobileToolCallCard", "MobileDelegatedTaskCard", "MobileDrawer", "MobileTaskDerivationSheet", "MobileMessageRewindSheet", "MobileSessionDerivationMarker", "MobileComposerAtomSheet", "MobileCommandHelpSheet", "MobileQuoteSelectionSheet", "MobileRuntimeControlsSheet", "MobileNativeTreeSheet", "MobileSessionMentionSheet", "MobileWorkspaceMentionSheet", "MobileCatalogMentionSheet", "MobileConversationShareBar", "MobileConversationShareRenderer", "MobileImageLightbox", "MobileMediaPlayer", "MobilePdfViewer", "MobileModelViewer", "MobileOfflineNotice", "MobileAutomationsScreen", "MobilePartnersScreen", "MobilePartnerDirectoryScreen", "MobilePartnerWorkingStatus", "MobilePartnerProfileSheet", "MobilePartnerResourcesScreen", "MobileExtensionsScreen", "MobileFilesBrowser", "MobileSettingsScreen", "MobileRemoteDesktopScreen", "MobileUpdateSurface"];
  for (const name of screens) vi.doMock(`./${name}`, () => new Proxy({}, {
    get: (_object, key) => key === "then" ? undefined : key === "MobileFilesPreviewPager" ? surface : () => null,
    has: () => true,
    getOwnPropertyDescriptor: () => ({ configurable: true, enumerable: true, value: () => null })
  }));
  vi.doMock("./MobileMarkdownMessage", () => ({ MobileMarkdownMessage: (props: { text: string; messageId?: string; streaming?: boolean }) =>
    createElement("div", { "data-markdown-message": props.messageId, "data-streaming": String(props.streaming) }, props.text) }));
  vi.doMock("./MobileConversationSearchSheet", () => ({ MobileConversationSearchSheet: (props: ComponentProps<typeof MobileConversationSearchSheet>) => {
    conversationSearch = props;
    return null;
  } }));
  vi.doMock("./MobileActionSheet", () => ({ MobileActionSheet: (props: NonNullable<typeof taskMessageActions> & { visible: boolean }) => {
    if (props.visible && props.items.some(item => item.id === "copy-text")) taskMessageActions = props;
    return null;
  } }));
  vi.doMock("./MobileInteractionSheet", () => ({ MobileInteractionSheet: (props: ComponentProps<typeof MobileInteractionSheet>) => {
    interactionSheet = props;
    return null;
  } }));
  vi.doMock("./MobileTaskTags", () => ({ MobileTaskTagDots: () => null, MobileTaskTagsSheet: () => null, mobileTaskTagName: () => "" }));
  vi.doMock("./use-mobile-task-header-role", () => ({ useMobileTaskHeaderRole: () => ({ role: taskRole, failed: taskReadFailed, retry() {} }) }));
  vi.doMock("./MobileTaskHeader", () => ({ MobileTaskHeader: (props: ComponentProps<typeof MobileTaskHeader>) => {
    header = props;
    return providerUsage ? createElement("div", { "data-task-menu-header": true }, props.menuHeader) : null;
  } }));
  vi.doMock("./MobileContextSheet", () => ({ MobileContextSheet: (props: ComponentProps<typeof MobileContextSheet>) => { contextSheet = props; return null; } }));
  vi.doMock("./MobileObjectiveSheet", () => ({ MobileObjectiveSheet: (props: MobileObjectiveSheetProps) => { objectiveSheet = props; return null; } }));
  vi.doMock("./MobilePartnerAvatar", () => ({ MobilePartnerAvatar: () => null, MobilePartnerAvatarProvider: surface }));
  vi.doMock("./MobilePartnerConversationRow", () => ({ MobilePartnerConversationRow: surface }));
  vi.doMock("./MobileKeyboardAvoidingView", () => ({ MobileKeyboardAvoidingView: surface, useMobileKeyboardState: () => ({ shown: false, height: 0 }) }));
  vi.doMock("./use-mobile-voice-input", () => ({ useMobileVoiceInput: () => ({ busy: false, recording: false, preparing: false, error: undefined }) }));
  vi.doMock("./use-mobile-partner-read", () => ({ useMobilePartnerIdentity: () => ({ ready: !taskReadFailed, partner: activePartner, retrySequence: 0 }),
    useMobilePartnerRead: () => ({ ready: !taskReadFailed, failed: taskReadFailed, partner: activePartner, retry() {} }) }));
  vi.doMock("./use-mobile-audio-artwork", () => ({ useMobileAudioArtwork: () => new Map() }));
  vi.doMock("./mobile-delegated-reader", () => ({ useMobileDelegatedTasks: () => ({ entries: empty, loading: false }) }));
  vi.doMock("./use-mobile-hidden-history", () => ({ useMobileHiddenHistory: () => false }));
  vi.doMock("./use-mobile-conversation-share", () => ({ useMobileConversationShare: () => ({ active: false, busy: false, selectedIds: [], enterVisible() {}, rowTouchHandlers() {} }) }));
  vi.doMock("./use-mobile-screenshot-selection", () => ({ useMobileScreenshotSelection() {} }));
  ({ FilesScreen, TaskScreen } = await import("./App"));
  ({ MobileMcpAppViewsProvider } = await import("./MobileMcpAppViews"));
}, 30_000);
beforeEach(async () => {
  current = true; resolveResource.mockReset().mockResolvedValue(resource); send.mockReset().mockResolvedValue(true);
  sideChatAvailable = false;
  openSideChat.mockReset().mockResolvedValue({ kind: "opened", sessionId: "side-child" });
  executeTaskAppCommand.mockReset().mockResolvedValue({ kind: "sideChat", status: "succeeded" });
  select.mockClear();
  stopControl = undefined; stopTaskTurn.mockReset().mockResolvedValue(true);
  returnToLatest.mockClear();
  loadEarlier.mockReset().mockResolvedValue(undefined);
  loadNewer.mockReset().mockResolvedValue(undefined);
  sharedQueue = []; retryQueueItem.mockClear(); retainedOutbox = []; retryOutbox.mockClear(); cancelOutbox.mockClear(); showAlert.mockClear();
  outboxOwnerCurrent = true;
  retainedDraftEditable = false;
  shareFilesItem.mockReset().mockResolvedValue(undefined);
  openFilesPreviewPager.mockReset().mockResolvedValue(undefined);
  taskMessageActions = undefined;
  writeClipboard.mockClear();
  nativeAppState.currentState = "active";
  timelineList = undefined; scrollTimelineToIndex.mockReset(); scrollTimelineToOffset.mockClear(); scrollTimelineToEnd.mockClear();
  sendFollowSourceKey = undefined; sendFollowPresentationKey = undefined; ordinaryTimelineTransportKey = undefined;
  activePartner = undefined; taskReadFailed = false; renderedState = state; privateDirectory.mockClear(); openPrivateThread.mockClear();
  activeObjectiveApi = undefined;
  pluginScreenSource = undefined; notifyPresentation = undefined;
  inputWindowAction = undefined; openInputWindow.mockClear();
  activeCollaborationApi = undefined; activeInputHandoffApi = undefined; providerUsage = undefined; taskRole = "ordinary";
  drafts.save(identity, plainTextMobileComposerDraft("/an arguments")); await drafts.flush(identity);
  host = document.body.appendChild(document.createElement("div")); root = createRoot(host);
});
afterEach(async () => { await act(async () => root?.unmount()); host?.remove(); vi.useRealTimers(); });
function taskScreen(messageFocus?: ComponentProps<typeof TaskScreen>["messageFocus"],
  onMessageFocusConsumed?: ComponentProps<typeof TaskScreen>["onMessageFocusConsumed"]) {
  return createElement(TaskScreen, { colors, state: renderedState, locale: "en", onBack() {}, onHome() {}, onNew() {}, onFiles() {},
    onOpenPartnerThread: openPrivateThread, onRemoteDesktop: openInputWindow, focusComposer: false, onComposerFocused() {}, onOpenDerivationOrigin: async () => false,
    messageFocus, onMessageFocusConsumed });
}
async function render(assertPalette = true): Promise<void> {
  await act(async () => root.render(taskScreen()));
  await act(async () => {});
  await act(async () => input.onFocus?.());
  await act(async () => input.onSelectionChange({ start: 3, end: 3 }, input.draft));
  await act(async () => {});
  if (assertPalette) { expect(input.editable).toBe(true); expect(input.selection).toEqual({ start: 3, end: 3 }); expect(palette.visible).toBe(true); expect(palette.checkingDraft).toBe(false); }
}

it("keeps a confirmed plugin screen presentation on the original task only until its authority retires", async () => {
  const screen = create(ExtensionLiveScreenSchema, { extensionId: "device", extensionRevision: { value: 4n },
    screenId: "phone", name: "Phone display", extensionName: "Device" });
  const leaseId = "extension_screen_" + "c".repeat(32);
  const open = vi.fn(async () => ({ lease: create(ExtensionLiveScreenLeaseSchema, { leaseId, sessionId: "session",
    screen, width: 100, height: 150, control: false, video: { fps: 30, quality: "auto" } }) }));
  const close = vi.fn(async () => ({ closed: true }));
  const list = vi.fn(async () => ({ screens: [screen] }));
  async function* watch(_request: unknown, { signal }: { signal: AbortSignal }) {
    yield create(WatchExtensionLiveScreenResponseSchema, { mediaType: "image/png", frame: Uint8Array.of(1, 2, 3),
      width: 100, height: 150, geometryRevision: 1 });
    if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
  }
  const ownerKey = sendFollowSourceKey = "plugin-screen-owner";
  const mayPresent = vi.fn(() => true);
  pluginScreenSource = { ownerKey, sessionId: "session", generation: 7n, presentationScope: ownerKey,
    canContinuePresentation: mayPresent,
    assertCurrent() { if (sendFollowSourceKey !== ownerKey) throw new Error("Retired foreground owner"); },
    api: { listExtensionLiveScreens: list, openExtensionLiveScreen: open, closeExtensionLiveScreen: close,
      watchExtensionLiveScreen: watch } as unknown as MobileTaskLiveScreenSource["api"] };
  const show = (foreground: boolean) => root.render(cloneElement(taskScreen(), {
    voiceSurfaceActive: foreground, allowScreenPresentation: true
  }));
  await act(async () => show(true));
  await act(async () => header.actions.find(item => item.label === "Phone display")!.onPress());
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "session", expectedSessionGeneration: 7n,
    screenId: "phone", expectedRevision: screen.extensionRevision, control: false }), expect.anything());
  for (const text of ["Display settings", "Enable Picture in Picture"]) {
    await act(async () => Array.from(host.querySelectorAll("button")).find(item => item.textContent === text)!.click());
  }
  await act(async () => notifyPresentation!("ready"));
  await act(async () => {
    changeNativeAppStatus("inactive");
    sendFollowSourceKey = undefined; taskRole = undefined; pluginScreenSource = undefined;
    changeNativeAppStatus("background"); show(false);
  });
  await act(async () => notifyPresentation!("active"));
  expect(header.actions.some(item => item.label === "Phone display")).toBe(false);
  expect(host.querySelector("[data-plugin-screen]")?.getAttribute("data-plugin-screen")).toBe(leaseId);
  expect(close).not.toHaveBeenCalled();
  mayPresent.mockReturnValue(false);
  await act(async () => show(false));
  expect(host.querySelector("[data-plugin-screen]")).toBeNull();
  expect(close).toHaveBeenCalledWith({ leaseId }, expect.anything());
  expect(list).toHaveBeenCalledOnce();
  expect(open).toHaveBeenCalledOnce();
});

it("protects the task loading, live and retry text only while a wallpaper is visible", async () => {
  taskReadFailed = true;
  renderedState = { ...state, liveStatus: "streaming" };
  const fill = "#ffffffF4";
  for (const canvas of ["transparent", undefined]) {
    await act(async () => root.render(cloneElement(taskScreen(), { colors: { ...colors, canvas, surface: fill } })));
    for (const label of ["Live events", "Read status could not be confirmed.", "Task controls are unavailable.", "Loading…"]) {
      const text = Array.from(host.querySelectorAll("div")).find(item => !item.children.length && item.textContent?.startsWith(label));
      expect(text, label).toBeDefined();
      const styles = [text, text?.parentElement].map(item => item?.getAttribute("data-style")).join();
      expect(styles.includes(`"backgroundColor":"${fill}"`), label).toBe(!!canvas);
    }
  }
});

it("preserves edits to the retained task draft while the same node reconnects", async () => {
  retainedDraftEditable = true;
  renderedState = { ...state, status: "connecting" };
  await act(async () => root.render(taskScreen()));
  expect(input.editable).toBe(true);
  const original = input.draft;
  const text = "Keep the draft edited during reconnect";
  await act(async () => input.onEdit(replaceMobileComposerRange(original, { start: 0, end: original.text.length }, text), original));
  expect(input.draft.text).toBe(text);
  const sendButton = Array.from(host.querySelectorAll("button")).find(button => button.getAttribute("aria-label") === mobileMessage("en", "composer.send"));
  expect(sendButton?.disabled).toBe(true);
  expect(send).not.toHaveBeenCalled();
  retainedDraftEditable = false;
  await act(async () => root.render(taskScreen()));
  expect(input.editable).toBe(false);
});

it("opens the linked Workspace preview when its direct preview was retired before Files mounted", async () => {
  const entry = create(WorkspaceEntrySchema, { workspaceId: "workspace", relativePath: "docs/manual.pdf",
    displayName: "manual.pdf", mediaType: "application/pdf", kind: FileKind.REGULAR,
    revision: create(FileRevisionSchema, { opaqueRevision: "original-pdf", byteSize: 601n }) });
  const source: MobileFilesComposerSource = { kind: "workspace-entry", entry };
  renderedState = { ...state, files: { ...emptyMobileFilesState(), open: true, status: "ready", authorityKey: "workspace-owner",
    location: { kind: "workspace", path: "docs" }, entries: [entry] } };
  const renderFiles = () => act(async () => root.render(createElement(FilesScreen, {
    colors, state: renderedState, locale: "en", initialSource: source, onBack() {}, onAdded() {}
  })));
  await renderFiles();
  await renderFiles();
  expect(openFilesPreviewPager).toHaveBeenCalledExactlyOnceWith(source, "name");
});

it.each([
  { locale: "en", byteSize: 30n * 1024n * 1024n + 1n, share: true },
  { locale: "zh-CN", byteSize: 256n * 1024n * 1024n, share: true },
  { locale: "en", byteSize: 256n * 1024n * 1024n + 1n, share: false }
] as const)("offers Share only for an eligible oversized PDF opened by name ($byteSize bytes)", async ({ locale, byteSize, share }) => {
  const source: MobileFilesComposerSource = { kind: "search-result", result: { kind: "workspace-name", relativePath: "paper.pdf" } };
  const preview: MobileFilePreview = { kind: "unsupported", title: "paper.pdf", sourceLabel: "paper.pdf", workspacePath: "paper.pdf",
    revisionKey: "original", mediaType: "application/pdf", byteSize, reason: { kind: "pdf-too-large", limitMiB: 30 } };
  renderedState = { ...state, files: { ...emptyMobileFilesState(), open: true, status: "ready", authorityKey: "workspace-owner",
    searchResults: [source.result], preview } };
  await act(async () => root.render(createElement(FilesScreen, { colors, state: renderedState, locale,
    initialSource: source, onBack() {}, onAdded() {} })));
  const modal = host.querySelector<HTMLElement>("[data-native-modal]")!;
  expect(modal.textContent).toContain(mobileMessage(locale, share ? "preview.pdfOversizeShare" : "preview.pdfOversize", { limit: 30 }));
  const button = modal.querySelector<HTMLButtonElement>(`button[aria-label="${mobileMessage(locale, "preview.shareTitle", { title: "paper.pdf" })}"]`);
  expect(shareFilesItem).not.toHaveBeenCalled();
  if (!share) { expect(button).toBeNull(); return; }
  await act(async () => button!.click());
  expect(shareFilesItem.mock.calls.map(([item]) => item)).toEqual([source]);
});

it.each([
  { locale: "en", show: "Show file details", hide: "Hide file details" },
  { locale: "zh-CN", show: "显示文件详情", hide: "收起文件详情" }
] as const)("shows selectable file details for the current Files preview and resets them on revision change ($locale)", async ({ locale, show, hide }) => {
  const title = "project-proposal-with-a-long-descriptive-title.final.pdf";
  const path = "workspace/drafts/设计/" + title;
  const source: MobileFilesComposerSource = { kind: "search-result", result: { kind: "workspace-name", relativePath: path } };
  const display = async (revisionKey: string) => {
    const preview: MobileFilePreview = { kind: "unsupported", title, sourceLabel: path, workspacePath: path,
      revisionKey, mediaType: "application/pdf", byteSize: 64n * 1024n * 1024n, reason: { kind: "pdf-too-large", limitMiB: 30 } };
    renderedState = { ...state, files: { ...emptyMobileFilesState(), open: true, status: "ready", authorityKey: "workspace-owner",
      searchResults: [source.result], preview } };
    await act(async () => root.render(createElement(FilesScreen, { colors, state: renderedState, locale,
      initialSource: source, onBack() {}, onAdded() {} })));
  };
  await display("first");
  const modal = host.querySelector<HTMLElement>("[data-native-modal]")!;
  const button = (label: string) => modal.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  const verify = (open: boolean) => {
    expect(button(open ? hide : show)).not.toBeNull();
    const identity = button(open ? hide : show)!.parentElement!;
    const header = identity.parentElement!;
    const actions = button(mobileMessage(locale, "preview.shareTitle", { title }))!.parentElement!;
    expect(actions).not.toBe(header);
    expect(actions.parentElement).toBe(header);
    expect(JSON.parse(header.dataset.style!)).toMatchObject({ flexDirection: "column", alignItems: "stretch" });
    expect(JSON.parse(identity.dataset.style!)).toMatchObject({ flexDirection: "row" });
    expect(JSON.parse(actions.dataset.style!)).toMatchObject({ flexDirection: "row", flexWrap: "wrap" });
    for (const text of [title, path]) {
      const row = Array.from(modal.querySelectorAll("[data-lines]")).find(node => node.textContent === text);
      expect(row?.getAttribute("data-lines")).toBe(open ? "all" : "1");
      expect(row?.getAttribute("data-selectable")).toBe(String(open));
      if (!open) expect(row?.getAttribute("data-ellipsis")).toBe("middle");
    }
    expect(button(mobileMessage(locale, "preview.shareTitle", { title }))).not.toBeNull();
    expect(shareFilesItem).not.toHaveBeenCalled();
  };
  verify(false);
  await act(async () => button(show)!.click());
  verify(true);
  await act(async () => button(hide)!.click());
  verify(false);
  await act(async () => button(show)!.click());
  await display("next");
  verify(false);
});

it("keeps the existing name-only action and explanation for a non-PDF unsupported preview", async () => {
  const source: MobileFilesComposerSource = { kind: "search-result", result: { kind: "workspace-name", relativePath: "raw.bin" } };
  const preview: MobileFilePreview = { kind: "unsupported", title: "raw.bin", sourceLabel: "raw.bin", workspacePath: "raw.bin",
    revisionKey: "binary", mediaType: "application/octet-stream", byteSize: 256n * 1024n * 1024n + 1n, reason: "Unknown binary format" };
  renderedState = { ...state, files: { ...emptyMobileFilesState(), open: true, status: "ready", authorityKey: "workspace-owner",
    searchResults: [source.result], preview } };
  await act(async () => root.render(createElement(FilesScreen, { colors, state: renderedState, locale: "en",
    initialSource: source, onBack() {}, onAdded() {} })));
  const modal = host.querySelector<HTMLElement>("[data-native-modal]")!;
  expect(modal.textContent).toContain("Unknown binary format");
  expect(modal.querySelector(`button[aria-label="${mobileMessage("en", "preview.shareTitle", { title: "raw.bin" })}"]`)).not.toBeNull();
  expect(shareFilesItem).not.toHaveBeenCalled();
});

it("shows the original file share failure in the open preview and retires it when the source changes", async () => {
  const source: MobileFilesComposerSource = { kind: "workspace-entry", entry: create(WorkspaceEntrySchema, {
    workspaceId: "workspace", relativePath: "notes.txt", displayName: "notes.txt", kind: FileKind.REGULAR,
    revision: create(FileRevisionSchema, { opaqueRevision: "one", byteSize: 7n })
  }) };
  const preview: MobileFilePreview = {
    kind: "text", title: "notes.txt", sourceLabel: "notes.txt", workspacePath: "notes.txt", mediaType: "text/plain",
    byteSize: 7n, revisionKey: "one", text: "example", languageId: "text", startByte: 0n, endByte: 7n,
    totalLines: 1, truncated: false
  };
  renderedState = { ...state, files: { ...emptyMobileFilesState(), open: true, status: "ready", authorityKey: "workspace-owner", preview } };
  const renderFiles = () => act(async () => root.render(createElement(FilesScreen, {
    colors, state: renderedState, locale: "en", initialSource: source, onBack() {}, onAdded() {}
  })));
  await renderFiles();
  const modal = host.querySelector<HTMLElement>("[data-native-modal]")!;
  const share = modal.querySelector<HTMLButtonElement>(`button[aria-label="${mobileMessage("en", "preview.shareTitle", { title: "notes.txt" })}"]`)!;
  shareFilesItem.mockRejectedValueOnce(new Error("Could not fetch the current source file"));
  await act(async () => share.click());
  expect(modal.querySelector('[role="alert"][aria-live="polite"]')?.textContent).toBe("Could not fetch the current source file");
  expect(host.textContent?.match(/Could not fetch the current source file/gu)).toHaveLength(1);
  expect(share.disabled).toBe(false);

  await act(async () => share.click());
  expect(modal.textContent).not.toContain("Could not fetch the current source file");
  expect(shareFilesItem.mock.calls.map(([input]) => input)).toEqual([source, source]);

  let rejectShare!: (error: Error) => void;
  shareFilesItem.mockImplementationOnce(() => new Promise((_, reject) => { rejectShare = reject; }));
  await act(async () => share.click());
  renderedState = { ...renderedState, files: { ...renderedState.files, preview: { ...preview, revisionKey: "two" } } };
  await renderFiles();
  await act(async () => rejectShare(new Error("Previous file revision could not be shared")));
  expect(host.textContent).not.toContain("Previous file revision could not be shared");
});

const groupOrigin = { senderSessionId: "", groupReply: {
  hostServerId: "private-host", roomId: "private-group", joinId: "private-join", groupName: "Review room",
  speakerId: "private-speaker", speakerName: "Visitor", messageId: "private-answer", threadRootId: "private-question"
} };
it("shows the original sender of a queued task letter and withholds paired identifiers", async () => {
  const queued = { sessionId: session.sessionId, state: QueueItemState.ACCEPTED, sourceKind: QueueSourceKind.BACKEND };
  sharedQueue = [
    create(QueueItemSchema, { ...queued, queueItemId: "local", taskMessageOrigin: { senderSessionId: "private-task", senderSessionTitle: "Draft review" } }),
    create(QueueItemSchema, { ...queued, queueItemId: "report", taskMessageOrigin: { senderSessionId: "private-task", senderSessionTitle: "Review", dispatchReceipt: "blocked" } }),
    create(QueueItemSchema, { ...queued, queueItemId: "remote", taskMessageOrigin: { senderSessionId: "private-task", senderDeviceId: "private-device", replyUnavailable: true } }),
    create(QueueItemSchema, { ...queued, queueItemId: "group", taskMessageOrigin: groupOrigin }),
    create(QueueItemSchema, { ...queued, queueItemId: "wrong", sourceKind: QueueSourceKind.UI, taskMessageOrigin: { senderSessionId: "private-task", senderSessionTitle: "Forged sender" } })
  ];
  await act(async () => root.render(taskScreen()));
  expect(host.textContent).toContain("From task Draft review");
  expect(host.textContent).toContain("From task Review · Task blocked");
  expect(host.textContent).toContain("From group Review room · Visitor");
  expect(host.textContent).toContain("Task on another computer");
  expect(host.textContent).not.toMatch(/private-|Forged sender/u);
});
it("folds a queued task letter for a Partner and retires its expanded body on replacement", async () => {
  activePartner = { ...peer, partnerId: "ada", displayName: "Ada", canonicalSessionId: "session" };
  const letter = (revision: bigint, text: string) => create(QueueItemSchema, {
    sessionId: session.sessionId, queueItemId: "pending", state: QueueItemState.ACCEPTED, sourceKind: QueueSourceKind.BACKEND,
    version: { generation: 1n, revision: { value: revision } }, taskMessageOrigin: { senderSessionId: "private-task", senderSessionTitle: "Draft review" },
    input: { parts: [{ content: { case: "text", value: text } }] }
  });
  sharedQueue = [letter(1n, "\n First line \nDetails on the next line")];
  await render(false);
  const toggle = () => host.querySelector<HTMLButtonElement>('[aria-label="From task Draft review"]')!;
  expect(host.textContent).toContain("First line");
  expect(host.textContent).not.toContain("Details on the next line");
  await act(async () => toggle().click());
  expect(host.textContent).toContain("Details on the next line");
  await act(async () => toggle().click());
  expect(host.textContent).not.toContain("Details on the next line");
  await act(async () => toggle().click());
  sharedQueue = [letter(2n, "Revised\nNew details")];
  await render(false);
  expect(host.textContent).toContain("Revised");
  expect(host.textContent).not.toContain("New details");
  expect(send).not.toHaveBeenCalled();
});
it("folds an accepted task letter only in its Partner conversation and opens only a current local sender", async () => {
  const sender = create(SessionSchema, { ...session, sessionId: "source", displayName: "Draft review" });
  const event = (eventId: string, paired = false) => create(EventSchema, { eventId,
    identity: { sessionId: "session" }, cursor: { generation: 1n, sequence: 1n, opaqueToken: "cursor" },
    payload: { kind: { case: "messageStarted", value: { messageId: "same-message", role: MessageRole.USER,
      userInputAccepted: true, taskMessageOrigin: eventId === "group" ? groupOrigin : paired
        ? { senderSessionId: "private-task", senderDeviceId: "private-device", replyUnavailable: false }
        : { senderSessionId: "source", senderSessionTitle: "Draft review", ...(eventId === "report" && { dispatchReceipt: "done" }) },
      userInput: { parts: [{ content: { case: "text", value: "First line\nExpanded details" } }] } } } } });
  renderedState = { ...state, owner: create(SnapshotSchema, { sessions: [session, sender] }), live: [event("original")] };
  await render(false);
  expect(host.textContent).toContain("Expanded details");
  renderedState = { ...renderedState, live: [event("report")] };
  await render(false);
  expect(host.textContent).toContain("From task Draft review · Task completed");
  renderedState = { ...renderedState, live: [event("original")] };
  activePartner = { ...peer, partnerId: "ada", displayName: "Ada", canonicalSessionId: "session" };
  await render(false);
  const open = () => host.querySelector<HTMLButtonElement>('[aria-label="Open source task"]');
  const toggle = () => host.querySelector<HTMLButtonElement>('[aria-label="From task Draft review"]')!;
  expect(host.textContent).toContain("First line");
  expect(host.textContent).not.toContain("Expanded details");
  expect(open()).toBeNull();
  await act(async () => toggle().click());
  expect(select).not.toHaveBeenCalled();
  expect(host.textContent).toContain("Expanded details");
  await act(async () => open()!.click());
  expect(select).toHaveBeenCalledExactlyOnceWith("source");
  renderedState = { ...renderedState, owner: snapshot, live: [event("replacement")] };
  await render(false);
  expect(host.textContent).not.toContain("Expanded details");
  await act(async () => toggle().click());
  expect(open()).toBeNull();
  renderedState = { ...renderedState, live: [event("paired", true)] };
  await render(false);
  expect(host.textContent).not.toMatch(/Expanded details|private-task|private-device/u);
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Task on another computer"]')!.click());
  expect(host.textContent).toContain("Expanded details");
  expect(open()).toBeNull();
  renderedState = { ...renderedState, live: [event("group")] };
  await render(false);
  expect(host.textContent).toContain("From group Review room · Visitor");
  expect(host.textContent).toContain("Expanded details");
  expect(host.textContent).not.toContain("private-");
  expect(open()).toBeNull();
  expect(host.querySelector('[aria-label="From group Review room · Visitor"]')).toBeNull();
  expect(select).toHaveBeenCalledOnce();
});
it("distinguishes a missing work directory from an unavailable attachment and retries only the original input", async () => {
  const original = create(QueueItemSchema, { queueItemId: "failed", sessionId: session.sessionId, runId: "original-run",
    state: QueueItemState.FAILED, retryBeforeDispatch: true, dispatchOutcome: QueueInputDispatchOutcome.NOT_DISPATCHED,
    error: { code: "WORKDIR_MISSING", message: "private diagnostic" },
    input: { parts: [{ content: { case: "text", value: "Original retained input" } }] } });
  sharedQueue = [original];
  await render(false);
  expect(host.textContent).toContain("Working directory missing");
  expect(host.textContent).toContain("Original retained input");
  expect(host.textContent).not.toContain("private diagnostic");
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Retry"]')!.click());
  expect(retryQueueItem).toHaveBeenCalledExactlyOnceWith(original);
  expect(send).not.toHaveBeenCalled();
  sharedQueue = [{ ...original, error: { ...original.error!, code: "PI_WORKSPACE_DIRECTORY_UNAVAILABLE", message: "WORKDIR_MISSING" } }];
  await render(false);
  expect(host.textContent).not.toContain("Working directory missing");
});
it("toggles an individual queue hold only for the selected message in the original task", async () => {
  const first = create(QueueItemSchema, { queueItemId: "first", sessionId: session.sessionId, sourceKind: QueueSourceKind.UI,
    state: QueueItemState.ACCEPTED, deliveryMode: QueueDeliveryMode.FOLLOW_UP, version: { generation: 1n, revision: { value: 1n } } });
  const second = { ...first, queueItemId: "second", held: true };
  sharedQueue = [first, second];
  await render(false);
  const button = (label: string) => host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
  expect(host.textContent).toContain("Held");
  await act(async () => button("Hold message").click());
  expect(setQueueItemHold).toHaveBeenCalledExactlyOnceWith(first, true);
  await act(async () => button("Release message").click());
  expect(setQueueItemHold).toHaveBeenLastCalledWith(second, false);
  expect(send).not.toHaveBeenCalled();
});
it("renders the Host participant on pending and retryable inputs without exposing private identifiers", async () => {
  const author = { sessionId: session.sessionId, memberId: "private-member", shareId: "private-share",
    memberGeneration: 2n, shareGeneration: 1n, displayName: "  Ana\n👩‍💻 " };
  sharedQueue = [
    create(QueueItemSchema, { queueItemId: "pending", sessionId: session.sessionId, state: QueueItemState.ACCEPTED,
      sharedTaskAuthor: author, input: { parts: [{ content: { case: "text", value: "Queued from guest" } }] } }),
    create(QueueItemSchema, { queueItemId: "retry", sessionId: session.sessionId, state: QueueItemState.FAILED,
      sharedTaskAuthor: { ...author, displayName: "private-\u200bmember" },
      input: { parts: [{ content: { case: "text", value: "Retry original" } }] } })
  ];
  await act(async () => root.render(taskScreen()));
  expect(host.textContent).toContain("Ana 👩‍💻");
  expect(host.textContent).toContain("Queued from guest");
  expect(host.textContent).toContain(mobileMessage("en", "task.sharedParticipant"));
  expect(host.textContent).toContain("Retry original");
  expect(host.textContent).not.toContain("private-");
});

it("positions a restored accepted row before its exact assistant on the mounted task, not in an older window", async () => {
  const operationId = "accepted-first";
  retainedOutbox = [{ id: operationId, operationId,
    owner: { profileId: "profile", origin: "https://owned.invalid", serverId: "server", connectionId: "connection", deviceId: "device" },
    sessionId: "session", backendId: "backend", targetId: "target", runtimeGeneration: "7", createdAt: 1000,
    deliveryMode: QueueDeliveryMode.PROMPT, permissionMode: PermissionMode.ASK, planMode: false,
    input: plainTextMobileComposerDraft("Sent before reconnect"), storageIds: [], state: "accepted", attempted: true,
    queueReceipt: { queueItemId: "original-queue", runId: "original-run", acceptedSequence: "99" } }];
  const previous = taskUserInput("previous", "other", 1n, "An older question");
  const reply = taskAssistantDelta("reply", 2n, "The reply");
  reply.identity = create(EventIdentitySchema, { sessionId: "session", backendId: "backend", targetId: "target", generation: 7n,
    operationId, queueItemId: "original-queue", runId: "original-run" });
  renderedState = { ...state, live: [previous, reply] };
  await act(async () => root.render(taskScreen()));
  expect(timelineList!.data).toMatchObject([{ id: "previous" }, { operationId, optimistic: true, pendingSend: { phase: "accepted" } },
    { id: "streaming-reply" }]);
  renderedState = { ...renderedState, window: [previous] };
  await act(async () => root.render(taskScreen()));
  expect(timelineList!.data).toMatchObject([{ id: "previous" }]);
  expect(send).not.toHaveBeenCalled();
});

it("offers the original retained input retry in the latest timeline only after non-admission was confirmed", async () => {
  sendFollowSourceKey = "owned-task";
  const original: MobileTaskOutboxRecord = { id: "source-input", operationId: "original-offline-operation",
    owner: { profileId: "profile", origin: "https://owned.invalid", serverId: "server", connectionId: "connection", deviceId: "device" },
    sessionId: "session", backendId: "backend", targetId: "target", runtimeGeneration: "7", createdAt: 1000,
    deliveryMode: QueueDeliveryMode.PROMPT, permissionMode: PermissionMode.ASK, planMode: false,
    input: plainTextMobileComposerDraft("Original retained input"), storageIds: [], state: "confirming", attempted: true };
  retainedOutbox = [original];
  await act(async () => root.render(taskScreen()));
  const button = (key: "common.retry" | "receipt.check") => Array.from(host.querySelectorAll("button"))
    .find(item => item.getAttribute("aria-label") === mobileMessage("en", key));
  expect(button("receipt.check")).toBeDefined();
  expect(button("common.retry")).toBeUndefined();

  retainedOutbox = [{ ...original, state: "failed", failureKind: "not-admitted" }];
  outboxOwnerCurrent = false;
  await act(async () => root.render(taskScreen()));
  expect(host.textContent).not.toContain(original.input.text);
  expect(host.textContent).toContain(mobileMessage("en", "task.outboxOwnerUnverified"));
  expect(button("receipt.check")).toBeDefined();
  expect(button("common.retry")).toBeUndefined();
  expect(retryOutbox).not.toHaveBeenCalled();
  outboxOwnerCurrent = true;
  await act(async () => root.render(taskScreen()));
  expect(button("receipt.check")).toBeDefined();
  const retry = button("common.retry")!;
  expect(retry.disabled).toBe(false);
  await act(async () => retry.click());
  expect(retryOutbox).toHaveBeenCalledExactlyOnceWith(original.id);
  expect(send).not.toHaveBeenCalled();
});

it.each(["", "Unsent follow-up"])("mounts the current ordinary stop and keeps any composer draft (%s)", async text => {
  sendFollowSourceKey = "owned-task";
  stopControl = { authorityKey: "displayed-turn", pending: false };
  drafts.save(identity, plainTextMobileComposerDraft(text));
  await drafts.flush(identity);
  await act(async () => root.render(taskScreen()));
  const button = (label: string) => Array.from(host.querySelectorAll("button")).find(item => item.getAttribute("aria-label") === label);
  const stop = () => button(mobileMessage("en", "composer.stop"));
  expect(stop()?.disabled).toBe(false);
  expect(button(mobileMessage("en", "composer.send"))?.disabled).toBe(text ? false : undefined);
  await act(async () => stop()!.click());
  expect(stopTaskTurn).toHaveBeenCalledExactlyOnceWith("displayed-turn", expect.any(Function));
  expect(stopTaskTurn.mock.calls[0]![1]()).toBe(true);
  expect(send).not.toHaveBeenCalled();
  expect(input.draft.text).toBe(text);

  stopControl = { authorityKey: "displayed-turn", pending: true };
  await act(async () => root.render(taskScreen()));
  expect(stop()?.disabled).toBe(true);
  await act(async () => stop()!.click());
  expect(stopTaskTurn).toHaveBeenCalledOnce();
  taskRole = "worker";
  await act(async () => root.render(taskScreen()));
  expect(stop()).toBeUndefined();
  expect(stopTaskTurn.mock.calls[0]![1]()).toBe(false);
});

it("shows Codex reconnect counts on the current Mobile task and clears them when the same Run resumes", async () => {
  const running = create(SnapshotSchema, { generation: 14n,
    sessions: [{ ...session, state: SessionState.RUNNING, nativeBinding: create(NativeSessionBindingSchema, { runtimeGeneration: 7n }) }],
    runs: [{ runId: "run", sessionId: "session", activeAttemptId: "attempt", state: RunState.RETRYING }] });
  const retry = (sequence: bigint, status: RetryState, attemptNumber: number) => create(EventSchema, {
    eventId: `codex-reconnect-${sequence}`, identity: { sessionId: "session", runId: "run", attemptId: "attempt", generation: 7n },
    cursor: { generation: 14n, sequence }, payload: { kind: { case: "retryChanged", value: {
      runId: "run", attemptId: "attempt", state: status, attemptNumber, maxAttempts: 5, error: { code: "CODEX_NATIVE_RECONNECT" }
    } } }
  });
  const first = retry(1n, RetryState.WAITING, 1);
  renderedState = { ...state, owner: running, detail: running, liveStatus: "streaming", live: [first] };
  await act(async () => root.render(taskScreen()));
  expect(host.textContent).toContain(mobileMessage("en", "task.codexReconnecting", { attempt: 1, maxAttempts: 5 }));
  const second = retry(2n, RetryState.WAITING, 2);
  renderedState = { ...renderedState, live: [first, second] };
  await act(async () => root.render(taskScreen()));
  expect(host.textContent).toContain(mobileMessage("en", "task.codexReconnecting", { attempt: 2, maxAttempts: 5 }));
  renderedState = { ...renderedState, live: [first, second, retry(3n, RetryState.SUCCEEDED, 2)] };
  await act(async () => root.render(taskScreen()));
  expect(host.textContent).toContain(mobileMessage("en", "task.live"));
  expect(host.textContent).not.toContain("Codex is reconnecting");
  expect(timelineList?.data).toEqual([]);
});

it("shows an interrupted native sample in TaskScreen while the same Run continues and retires only that item's notice on completion", async () => {
  const running = create(SnapshotSchema, { generation: 14n,
    sessions: [{ ...session, state: SessionState.RUNNING, nativeBinding: create(NativeSessionBindingSchema, { runtimeGeneration: 7n }) }],
    runs: [{ runId: "run", sessionId: "session", activeAttemptId: "attempt", state: RunState.RETRYING }] });
  const eventIdentity = { sessionId: "session", runId: "run", attemptId: "attempt", generation: 7n };
  const delta = create(EventSchema, { eventId: "partial-A", identity: eventIdentity, cursor: { generation: 14n, sequence: 1n },
    payload: { kind: { case: "textDelta", value: { messageId: "native-A", delta: "Received partial A." } } } });
  const interrupted = create(EventSchema, { eventId: "interrupted-A", identity: eventIdentity, cursor: { generation: 14n, sequence: 2n },
    payload: { kind: { case: "statusStream", value: { statusId: "codex_sampling_interrupted:native-A", terminal: true, label: "Response interrupted" } } } });
  renderedState = { ...state, owner: running, detail: running, liveStatus: "streaming", live: [delta] };
  await act(async () => root.render(taskScreen()));
  expect(host.querySelector('[data-markdown-message="native-A"]')?.getAttribute("data-streaming"), JSON.stringify({
    rows: timelineList?.data, html: host.innerHTML.slice(-4_000)
  }, (_key, value) => typeof value === "bigint" ? value.toString() : value).slice(0, 6_000)).toBe("true");
  renderedState = { ...renderedState, live: [delta, interrupted] };
  await act(async () => root.render(taskScreen()));
  expect(host.querySelector('[data-markdown-message="native-A"]')?.textContent).toBe("Received partial A.");
  expect(host.querySelector('[data-markdown-message="native-A"]')?.getAttribute("data-streaming")).toBe("false");
  expect(host.textContent).toContain(mobileMessage("en", "task.samplingInterrupted"));
  expect(timelineList?.data).toMatchObject([{ id: "native-A", completed: false, samplingInterrupted: true }]);
  const complete = (id: string, sequence: bigint) => create(EventSchema, { eventId: `${id}-complete`, identity: eventIdentity,
    cursor: { generation: 14n, sequence }, payload: { kind: { case: "messageCompleted", value: {
      messageId: id, role: MessageRole.ASSISTANT, nativeIdentity: { entryId: id }, blocks: [{ content: { case: "text", value: `Full ${id}.` } }] } } } });
  renderedState = { ...renderedState, live: [delta, interrupted, complete("native-B", 3n)] };
  await act(async () => root.render(taskScreen()));
  expect(host.querySelector('[data-markdown-message="native-A"]')?.textContent).toBe("Received partial A.");
  expect(host.textContent).toContain("Full native-B.");
  expect(host.textContent).toContain(mobileMessage("en", "task.samplingInterrupted"));
  const idle = create(SnapshotSchema, { generation: 14n,
    sessions: [create(SessionSchema, { ...running.sessions[0]!, state: SessionState.IDLE })],
    runs: [{ runId: "run", sessionId: "session", activeAttemptId: "attempt", state: RunState.SUCCEEDED }] });
  renderedState = { ...renderedState, owner: idle, detail: idle, liveStatus: "paused" };
  await act(async () => root.render(taskScreen()));
  expect(host.querySelector('[data-markdown-message="native-A"]')?.textContent).toBe("Received partial A.");
  expect(host.textContent).toContain(mobileMessage("en", "task.samplingInterrupted"));
  renderedState = { ...renderedState, live: [...renderedState.live, complete("native-A", 4n)] };
  await act(async () => root.render(taskScreen()));
  expect(host.textContent).toContain("Full native-A.");
  expect(host.textContent).not.toContain(mobileMessage("en", "task.samplingInterrupted"));
});

it("reads the actual task menu's Claude family quota using the owning model route", async () => {
  const model = create(ModelKeySchema, { providerId: "provider", modelId: "claude-opus-4[1m]" });
  const selected = create(SessionSchema, { ...session, model: create(ModelSelectionSchema, { model }) });
  const owner = create(SnapshotSchema, { sessions: [selected], models: [
    { backendId: "other-backend", key: model, source: { kind: ModelSourceKind.LOCAL, nativeAdapterKind: "pi" } },
    { backendId: selected.backendId, key: model, source: { kind: ModelSourceKind.LOCAL, nativeAdapterKind: "claude-agent-sdk-stdio" } }
  ] });
  const provider = create(ProviderDescriptorSchema, { backendId: selected.backendId, providerId: model.providerId, displayName: "Owner subscription",
    authenticationState: AuthenticationState.AUTHENTICATED, version: { generation: 0n, revision: { value: 1n } },
    capabilities: { schemaVersion: "joko.provider.v1", capabilities: [{ name: capabilityNames.providerAccountUsage, support: CapabilitySupport.SUPPORTED }] } });
  const read = vi.fn<MobileProviderUsageTransport["read"]>(async () => create(ProviderAccountUsageSnapshotSchema, { providerId: model.providerId,
    observedAt: { seconds: BigInt(Math.floor(Date.now() / 1000)) }, primaryWindow: { usedPercent: 20, windowMinutes: 300 }, modelWindows: [
      { displayName: "Claude Sonnet", window: { usedPercent: 87, windowMinutes: 10_080 } },
      { displayName: "Claude Opus", window: { usedPercent: 100, windowMinutes: 10_080 } }
    ] }));
  providerUsage = { ownerKey: "owned-usage", providers: [provider], read };
  renderedState = { ...state, detail: owner, owner };
  await act(async () => root.render(taskScreen()));
  expect(read).not.toHaveBeenCalled();
  await act(async () => header.onMenuVisibilityChange(true));
  expect(read).toHaveBeenCalledExactlyOnceWith(selected.backendId, model.providerId, expect.any(AbortSignal));
  const menu = host.querySelector("[data-task-menu-header]");
  expect(menu?.textContent).toContain("80% remaining");
  expect(menu?.textContent).toContain("Claude Opus");
  expect(Array.from(menu?.querySelectorAll("div") ?? []).some(row => row.children[0]?.textContent?.startsWith("Claude Opus")
    && row.children[1]?.textContent === "0% remaining")).toBe(true);
  expect(menu?.textContent).not.toContain("Claude Sonnet");
  const other = create(SnapshotSchema, { ...owner, models: owner.models.map(row => row.backendId === selected.backendId && row.source
    ? { ...row, source: { ...row.source, nativeAdapterKind: "pi" } } : row) });
  renderedState = { ...state, detail: other, owner: other };
  await act(async () => root.render(taskScreen()));
  expect(host.querySelector("[data-task-menu-header]")?.textContent).not.toContain("Claude Opus");
});

describe("actual App slash Skill selection", () => {
  it("adopts fresh full identity into the retained draft, restores it and only sends after explicit action", async () => {
    await render();
    await act(async () => input.onCommandPaletteKey?.("Enter"));
    expect(resolveResource).toHaveBeenCalledWith(runtime.surfaceOwnerKey, catalog, command, expect.any(AbortSignal));
    expect(input.draft.text).toBe("/analysis arguments");
    expect(input.draft.mentions).toMatchObject([{ kind: "resource", resourceId: "opaque-skill", discoveredRevision: "content-sha", resourceVersion: "11", runtimeGeneration: "7", start: 0, end: 9 }]);
    expect(input.draft.slashCommands).toEqual([]); expect(send).not.toHaveBeenCalled();
    const retained = drafts.readSync(identity)!; expect(retained).toEqual(input.draft);
    expect(mobileComposerInput(retained).mentionRanges).toMatchObject([{ start: 0, end: 9 }]);
    await act(async () => root.unmount()); root = createRoot(host); await render(false);
    expect(input.draft).toEqual(retained);
    const button = Array.from(host.querySelectorAll("button")).find((element) => element.textContent === mobileMessage("en", "composer.send"));
    expect(button).toBeDefined();
    await act(async () => button!.click());
    expect(send).toHaveBeenCalledWith(retained, expect.objectContaining({ operationId: "selected-occurrence" }));
  });
  it("keeps a failed slash Skill draft editable and can retry the formal selection without sending", async () => {
    await render();
    resolveResource.mockRejectedValueOnce(new Error("Skill unavailable"));
    await act(async () => palette.onSelect(command));
    expect(input.draft.text).toBe("/an arguments"); expect(input.draft.mentions).toEqual([]);
    expect(host.textContent).toContain("Skill unavailable"); expect(input.editable).toBe(true);
    vi.mocked(client.listTaskRuntimeCommands).mockResolvedValueOnce({ ...catalog });
    await act(async () => palette.onRetry());
    await act(async () => palette.onSelect(command));
    expect(input.draft.mentions[0]).toMatchObject({ resourceId: "opaque-skill" }); expect(send).not.toHaveBeenCalled();
  });
  it.each(["edit", "owner", "cancel", "ime"] as const)("does not adopt a late formal Skill after %s retirement", async (retirement) => {
    await render();
    let finish!: (value: typeof resource) => void;
    resolveResource.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const original = input.draft;
    await act(async () => palette.onSelect(command));
    await act(async () => {
      if (retirement === "edit") input.onEdit(replaceMobileComposerRange(original, { start: original.text.length, end: original.text.length }, " changed"), original);
      if (retirement === "owner") current = false;
      if (retirement === "cancel") palette.onClose();
      if (retirement === "ime") input.onCompositionChange?.(true);
      finish(resource);
    });
    expect(input.draft.text).toBe(retirement === "edit" ? "/an arguments changed" : "/an arguments");
    expect(input.draft.mentions).toEqual([]); expect(send).not.toHaveBeenCalled();
  });
});

it("dispatches a typed /side from the actual composer through the Side Chat command", async () => {
  sideChatAvailable = true;
  const source = plainTextMobileComposerDraft("/side A question for the child");
  drafts.save(identity, source);
  await drafts.flush(identity);
  await render(false);
  const button = Array.from(host.querySelectorAll("button")).find(element => element.textContent === mobileMessage("en", "composer.send"));
  await act(async () => button!.click());
  expect(executeTaskAppCommand).toHaveBeenCalledExactlyOnceWith(appControls.surfaceOwnerKey, {
    kind: "sideChat", text: "A question for the child"
  }, source);
  expect(send).not.toHaveBeenCalled();
});

it.each(["ordinary open", "manual drag", "explicit message focus"] as const)("uses the initial task tail only for an %s", async (opening) => {
  vi.useFakeTimers();
  sendFollowSourceKey = "task-source";
  renderedState = { ...state, live: Array.from({ length: 24 }, (_, index) =>
    taskUserInput(`input-${index}`, `operation-${index}`, BigInt(index + 1), `Existing input ${index}`)) };
  const focus = opening === "explicit message focus"
    ? { requestId: 1, sessionId: "session", messageId: "input-3", messageEventId: "input-3" } : undefined;
  await act(async () => root.render(taskScreen(focus)));
  expect(timelineList?.data).toHaveLength(24);
  if (opening === "manual drag") await act(async () => timelineList?.onScrollBeginDrag?.());
  await act(async () => {
    timelineList?.onContentSizeChange?.(400, 1_600);
    timelineList?.onContentSizeChange?.(400, 1_700);
    timelineList?.onContentSizeChange?.(400, 1_800);
  });
  expect(scrollTimelineToEnd.mock.calls).toEqual(opening === "ordinary open" ? [[{ animated: false }], [{ animated: false }]] : []);
});

it("keeps the original runtime handoff in view while its inspection displaces the later reply", async () => {
  vi.useFakeTimers();
  sendFollowSourceKey = "task-source";
  const handoff = create(EventSchema, { eventId: "switch", identity: { sessionId: "session" }, cursor: { generation: 1n, sequence: 2n },
    payload: { kind: { case: "runtimeHandoff", value: { fromBackendId: "first", toBackendId: "second", modelId: "next" } } } });
  renderedState = { ...state, live: [taskUserInput("prompt", "first", 1n, "A question"), handoff, taskAssistantAnswer("answer", 3n)] };
  readRuntimeHandoff.mockResolvedValueOnce(create(RuntimeHandoffInspectionSchema, { consumed: true, preview: "The original continuation" }));
  await mountMeasuredTimelineTail();
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="View handoff"]')!.click());
  expect(readRuntimeHandoff).toHaveBeenCalledExactlyOnceWith("task-source", "switch", expect.any(AbortSignal));
  expect(host.textContent).toContain("Sent to the runtime");
  expect(host.textContent).toContain("The original continuation");
  await act(async () => {
    timelineList!.onContentSizeChange!(400, 1_670);
    timelineList!.onContentSizeChange!(400, 2_500);
  });
  expect(scrollTimelineToEnd).not.toHaveBeenCalled();
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Hide handoff"]')!.click());
  expect(host.textContent).not.toContain("The original continuation");
  expect(readRuntimeHandoff.mock.calls[0]![2].aborted).toBe(true);
});

it("retires the pending native scroll retry when the open conversation search clears its hit", async () => {
  vi.useFakeTimers();
  renderedState = { ...state, live: [taskUserInput("first", "first-operation", 1n, "First match"),
    taskUserInput("second", "second-operation", 2n, "Second match")] };
  await act(async () => root.render(taskScreen()));
  const action = header.actions.find(item => item.id === "search")!;
  expect(action.disabled).toBe(false);
  await act(async () => action.onPress());
  expect(conversationSearch.visible).toBe(true);
  await act(async () => conversationSearch.onFocus({ itemKey: "second", sourceKey: "second" }));
  await act(async () => vi.advanceTimersByTimeAsync(30));
  expect(scrollTimelineToIndex).toHaveBeenCalledExactlyOnceWith({ index: 1, animated: false, viewPosition: 0.2 });
  await act(async () => timelineList?.onScrollToIndexFailed?.({ index: 1, averageItemLength: 100 }));
  expect(scrollTimelineToOffset).toHaveBeenCalledExactlyOnceWith({ offset: 100, animated: false });
  await act(async () => conversationSearch.onFocus(undefined));
  await act(async () => vi.advanceTimersByTimeAsync(100));
  expect(conversationSearch.visible).toBe(true);
  expect(scrollTimelineToIndex).toHaveBeenCalledTimes(1);
});

it("follows the measured ordinary tail through streaming growth until the reader scrolls up", async () => {
  vi.useFakeTimers();
  sendFollowSourceKey = "task-source";
  const streaming = create(SnapshotSchema, { sessions: [create(SessionSchema, { ...session, state: SessionState.RUNNING })] });
  const prompt = taskUserInput("prompt", "prompt-operation", 1n, "A task question");
  const first = taskAssistantDelta("first-delta", 2n, "Streaming");
  renderedState = { ...state, owner: streaming, detail: streaming, live: [prompt, first] };
  await mountMeasuredTimelineTail();

  const second = taskAssistantDelta("second-delta", 3n, " reply");
  renderedState = { ...renderedState, live: [prompt, first, second] };
  await act(async () => root.render(taskScreen()));
  expect(timelineList!.data).toContainEqual(expect.objectContaining({ id: "streaming-reply", text: "Streaming reply" }));
  await act(async () => {
    // Native layout can report the old offset with the new height first.
    timelineList!.onScroll!(timelineScrollSample(1_200, 1_800));
    timelineList!.onContentSizeChange!(400, 1_800);
    timelineList!.onContentSizeChange!(400, 1_800);
  });
  expect(scrollTimelineToEnd).toHaveBeenCalledExactlyOnceWith({ animated: false });
  expect(timelineLatestButton()).toBeUndefined();

  await act(async () => {
    const bottom = timelineScrollSample(1_400, 1_800), earlier = timelineScrollSample(600, 1_800);
    timelineList!.onScroll!(bottom);
    timelineList!.onScrollBeginDrag!(bottom);
    timelineList!.onScrollEndDrag!(bottom);
    timelineList!.onMomentumScrollBegin!();
    timelineList!.onScroll!(earlier);
    timelineList!.onMomentumScrollEnd!(earlier);
  });
  renderedState = { ...renderedState, live: [prompt, first, second, taskAssistantDelta("third-delta", 4n, " keeps growing")] };
  await act(async () => root.render(taskScreen()));
  await act(async () => timelineList!.onContentSizeChange!(400, 2_000));
  expect(scrollTimelineToEnd).toHaveBeenCalledTimes(1);
  expect(timelineLatestButton()).toBeUndefined();

  renderedState = { ...renderedState, live: [...renderedState.live, taskAssistantAnswer("stream-completed", 5n, "streaming-reply")] };
  await act(async () => root.render(taskScreen()));
  expect(timelineLatestButton()).toBeUndefined();
});

it("releases an unmeasured reply anchor and retries only on later growth", async () => {
  vi.useFakeTimers();
  sendFollowSourceKey = "task-source";
  renderedState = { ...state, live: [taskUserInput("prompt", "prompt-operation", 1n, "A question"), taskAssistantAnswer("answer", 2n)] };
  await mountMeasuredTimelineTail();
  await act(async () => {
    timelineList!.measureRow(1, 600);
    timelineList!.onContentSizeChange!(400, 2_000);
    timelineList!.onScrollToIndexFailed!({ index: 1, averageItemLength: 100 });
    timelineList!.measureRow(1, 620);
  });
  expect(scrollTimelineToIndex).toHaveBeenCalledTimes(1);
  expect(scrollTimelineToEnd).toHaveBeenCalledExactlyOnceWith({ animated: false });
  expect(timelineLatestButton()).toBeUndefined();
  await act(async () => timelineList!.onContentSizeChange!(400, 2_020));
  expect(scrollTimelineToIndex).toHaveBeenCalledTimes(2);
  expect(timelineLatestButton()).toBeDefined();
});

it.each(["jump button", "manual return"] as const)("holds the measured long reply once until %s, then follows this answer only", async mode => {
  vi.useFakeTimers();
  sendFollowSourceKey = "task-source";
  const streaming = create(SnapshotSchema, { sessions: [create(SessionSchema, { ...session, state: SessionState.RUNNING })] });
  const prompt = taskUserInput("prompt", "prompt-operation", 1n, "A task question");
  const first = taskAssistantDelta("first-delta", 2n, "A short answer");
  renderedState = { ...state, owner: streaming, detail: streaming, live: [prompt, first] };
  await mountMeasuredTimelineTail();
  await act(async () => {
    timelineList!.measureRow(1, 120);
    timelineList!.onContentSizeChange!(400, 1_700);
  });
  expect(scrollTimelineToEnd).toHaveBeenCalledExactlyOnceWith({ animated: false });
  scrollTimelineToEnd.mockClear();

  renderedState = { ...renderedState, live: [prompt, first, taskAssistantDelta("long", 3n, "\nMore content".repeat(25))] };
  await act(async () => root.render(taskScreen()));
  await act(async () => {
    timelineList!.measureRow(1, 600);
    timelineList!.onContentSizeChange!(400, 2_180);
  });
  expect(scrollTimelineToIndex).toHaveBeenCalledExactlyOnceWith({ index: 1, animated: false, viewPosition: 0, viewOffset: 16 });
  expect(timelineLatestButton()).toBeDefined();
  await act(async () => {
    timelineList!.onScroll!(timelineScrollSample(1_564, 2_180));
    timelineList!.measureRow(1, 720);
    timelineList!.onContentSizeChange!(400, 2_300);
  });
  expect(scrollTimelineToIndex).toHaveBeenCalledTimes(1);
  expect(scrollTimelineToEnd).not.toHaveBeenCalled();

  if (mode === "jump button") {
    await act(async () => timelineLatestButton()!.click());
    expect(scrollTimelineToEnd).toHaveBeenCalledExactlyOnceWith({ animated: false });
  } else {
    await act(async () => {
      const current = timelineScrollSample(1_564, 2_300), mid = timelineScrollSample(1_750, 2_300);
      timelineList!.onScrollBeginDrag!(current);
      timelineList!.onScroll!(mid);
      timelineList!.onScrollEndDrag!(mid);
      timelineList!.onContentSizeChange!(400, 2_400);
    });
    expect(scrollTimelineToEnd).not.toHaveBeenCalled();
    await act(async () => {
      const mid = timelineScrollSample(1_750, 2_400), bottom = timelineScrollSample(2_000, 2_400);
      timelineList!.onScrollBeginDrag!(mid);
      timelineList!.onScroll!(bottom);
      timelineList!.onScrollEndDrag!(bottom);
    });
  }
  expect(timelineLatestButton()).toBeUndefined();
  scrollTimelineToEnd.mockClear();
  await act(async () => {
    timelineList!.measureRow(1, 1_000);
    timelineList!.onContentSizeChange!(400, 2_580);
  });
  expect(scrollTimelineToEnd).toHaveBeenCalledExactlyOnceWith({ animated: false });
  expect(scrollTimelineToIndex).toHaveBeenCalledTimes(1);

  const next = taskUserInput("next", "next-operation", 5n, "Next question");
  renderedState = { ...state, live: [prompt, taskAssistantAnswer("first-answer", 4n), next, taskAssistantAnswer("next-answer", 6n)] };
  await act(async () => root.render(taskScreen()));
  await act(async () => {
    timelineList!.measureRow(3, 560);
    timelineList!.onContentSizeChange!(400, 3_000);
  });
  expect(scrollTimelineToIndex).toHaveBeenLastCalledWith({ index: 3, animated: false, viewPosition: 0, viewOffset: 16 });
  expect(timelineLatestButton()).toBeDefined();
});

it.each(["jump button", "manual return"] as const)("preserves older reading until a stable new tail and clears its notice by %s", async (returnMode) => {
  vi.useFakeTimers();
  sendFollowSourceKey = "task-source";
  const prompt = taskUserInput("loaded-prompt", "prompt-operation", 2n, "Loaded question");
  const answer = taskAssistantAnswer("loaded-answer", 3n);
  renderedState = { ...state, live: [prompt, answer] };
  await mountMeasuredTimelineTail();
  await act(async () => {
    const bottom = timelineScrollSample(1_200, 1_600), earlier = timelineScrollSample(500, 1_600);
    timelineList!.onScrollBeginDrag!(bottom);
    timelineList!.onScroll!(earlier);
    timelineList!.onScrollEndDrag!(earlier);
  });

  const earlierPage = taskUserInput("earlier-prompt", "earlier-operation", 1n, "Loaded from earlier history");
  renderedState = { ...renderedState, older: [earlierPage] };
  await act(async () => root.render(taskScreen()));
  await act(async () => timelineList!.onContentSizeChange!(400, 1_800));
  expect(timelineLatestButton()).toBeUndefined();
  expect(scrollTimelineToEnd).not.toHaveBeenCalled();

  const newPrompt = taskUserInput("another-prompt", "other-device-operation", 4n, "A new question");
  renderedState = { ...renderedState, live: [prompt, answer, newPrompt] };
  await act(async () => root.render(taskScreen()));
  expect(timelineList!.data).toContainEqual(expect.objectContaining({ id: "another-prompt" }));
  await act(async () => timelineList!.onContentSizeChange!(400, 2_000));
  expect(scrollTimelineToEnd).not.toHaveBeenCalled();
  expect(timelineLatestButton()).toBeDefined();

  if (returnMode === "jump button") {
    await act(async () => timelineLatestButton()!.click());
    expect(scrollTimelineToEnd).toHaveBeenCalledExactlyOnceWith({ animated: false });
  } else {
    await act(async () => {
      const earlier = timelineScrollSample(500, 2_000), bottom = timelineScrollSample(1_600, 2_000);
      timelineList!.onScrollBeginDrag!(earlier);
      timelineList!.onScroll!(bottom);
      timelineList!.onScrollEndDrag!(bottom);
    });
    expect(scrollTimelineToEnd).not.toHaveBeenCalled();
  }
  expect(timelineLatestButton()).toBeUndefined();
  scrollTimelineToEnd.mockClear();
  renderedState = { ...renderedState, live: [prompt, answer, newPrompt, taskAssistantAnswer("new-answer", 5n)] };
  await act(async () => root.render(taskScreen()));
  await act(async () => timelineList!.onContentSizeChange!(400, 2_200));
  expect(scrollTimelineToEnd).toHaveBeenCalledExactlyOnceWith({ animated: false });
  expect(timelineLatestButton()).toBeUndefined();
});

it.each(["connection", "around window", "foreground cycle"] as const)("retires the measured tail on a %s change", async (retirement) => {
  vi.useFakeTimers();
  sendFollowSourceKey = "task-source";
  const prompt = taskUserInput("prompt", "prompt-operation", 1n, "Initial question");
  renderedState = { ...state, live: [prompt] };
  await mountMeasuredTimelineTail();
  const oldList = timelineList!;
  if (retirement === "connection") sendFollowSourceKey = "replacement-connection";
  if (retirement === "around window") renderedState = { ...renderedState, window: [prompt] };
  if (retirement === "foreground cycle") {
    await act(async () => changeNativeAppStatus("background"));
    await act(async () => changeNativeAppStatus("active"));
  }
  await act(async () => root.render(taskScreen()));
  await act(async () => oldList.onContentSizeChange!(400, 1_800));
  expect(scrollTimelineToEnd).not.toHaveBeenCalled();
  expect(timelineLatestButton()).toBeUndefined();
});

it.each(["unmeasured input", "fast answer", "drag after seek", "manual drag", "newer input", "unconfirmed send"] as const)(
  "hands an accepted ordinary send to the actual task list once with %s", async (arrival) => {
    vi.useFakeTimers();
    sendFollowSourceKey = "task-source";
    const draft = plainTextMobileComposerDraft("Show the latest accepted input");
    const oldPrompt = taskUserInput("old-prompt", "previous-operation", 10n, "Older prompt");
    renderedState = { ...state, live: [oldPrompt] };
    let finish!: (accepted: boolean) => void;
    const receipt = new Promise<boolean>((resolve) => { finish = resolve; });
    send.mockImplementationOnce(async (value, observer) => {
      observer?.onProgress?.({ phase: "sending", input: value, sentAt: 2 });
      return receipt;
    });
    await render(false);
    await act(async () => {
      const bottom = timelineScrollSample(1_200, 1_600), earlier = timelineScrollSample(500, 1_600);
      timelineList!.onContentSizeChange!(400, 1_600);
      timelineList!.onScroll!(bottom);
      timelineList!.onScrollBeginDrag!(bottom);
      timelineList!.onScroll!(earlier);
      timelineList!.onScrollEndDrag!(earlier);
    });
    scrollTimelineToEnd.mockClear();
    await act(async () => input.onEdit(replaceMobileComposerRange(input.draft, { start: 0, end: input.draft.text.length }, draft.text), input.draft));
    const sendButton = Array.from(host.querySelectorAll("button")).find(button => button.textContent === mobileMessage("en", "composer.send"));
    expect(sendButton).toBeDefined();
    await act(async () => sendButton!.click());
    const operationId = send.mock.calls[0]?.[1]?.operationId;
    expect(operationId).toBe("selected-occurrence");
    expect(send.mock.calls[0]?.[1]?.ordinarySourceKey).toBe("task-source");
    const initialRows = timelineList!.data as readonly { operationId?: string; optimistic?: boolean }[];
    const provisional = initialRows.findIndex(row => row.operationId === operationId && row.optimistic);
    expect(provisional).toBeGreaterThanOrEqual(0);
    expect(provisional).toBeGreaterThan(initialRows.findIndex(row => row.operationId === "previous-operation"));
    expect(scrollTimelineToIndex).not.toHaveBeenCalled();

    if (arrival === "manual drag") await act(async () => timelineList?.onScrollBeginDrag?.());
    if (arrival === "unmeasured input") {
      const queued = create(QueueItemSchema, { queueItemId: "queued-input", sessionId: session.sessionId, backendId: session.backendId,
        targetId: session.targetId, sourceId: operationId, state: QueueItemState.ACCEPTED });
      renderedState = { ...renderedState, detail: create(SnapshotSchema, { ...renderedState.detail!, queueItems: [queued] }) };
      await act(async () => root.render(taskScreen()));
      scrollTimelineToIndex.mockImplementationOnce(({ index }) => timelineList?.onScrollToIndexFailed?.({ index, averageItemLength: 40 }));
      await act(async () => finish(true));
      expect(scrollTimelineToIndex).toHaveBeenCalledExactlyOnceWith({ index: provisional, animated: false, viewPosition: 0.2 });
      expect(scrollTimelineToOffset).toHaveBeenCalledExactlyOnceWith({ offset: provisional * 40, animated: false });
    } else if (arrival === "unconfirmed send") {
      await act(async () => finish(false));
      expect(scrollTimelineToIndex).not.toHaveBeenCalled();
    }
    const accepted = taskUserInput("accepted-prompt", operationId!, 11n, draft.text);
    const reply = create(EventSchema, { eventId: "quick-answer", identity: { sessionId: "session" }, cursor: { generation: 1n, sequence: 12n },
      payload: { kind: { case: "messageCompleted", value: { messageId: "quick-answer", role: MessageRole.ASSISTANT,
        blocks: [{ content: { case: "text", value: "Reply already arrived" } }] } } } });
    renderedState = { ...state, live: [oldPrompt, accepted, reply,
      ...(arrival === "newer input" ? [taskUserInput("other-prompt", "another-operation", 13n, "Newer independent prompt")] : [])] };
    await act(async () => root.render(taskScreen()));
    const rows = timelineList!.data as readonly { operationId?: string }[];
    const index = rows.findIndex(row => row.operationId === operationId);
    expect(index).toBeGreaterThan(rows.findIndex(row => row.operationId === "previous-operation"));
    expect(index).toBeLessThan(rows.length - 1);

    if (arrival !== "unmeasured input" && arrival !== "unconfirmed send") {
      expect(scrollTimelineToIndex).not.toHaveBeenCalled();
      await act(async () => finish(true));
    }
    const seek = arrival === "fast answer" || arrival === "unmeasured input" || arrival === "drag after seek";
    if (seek) {
      expect(scrollTimelineToIndex).toHaveBeenCalledExactlyOnceWith({ index, animated: false, viewPosition: 0.2 });
    } else {
      expect(scrollTimelineToIndex).not.toHaveBeenCalled();
    }
    await act(async () => {
      timelineList?.onContentSizeChange?.(400, 800);
      timelineList?.onContentSizeChange?.(400, 900);
    });
    expect(scrollTimelineToIndex).toHaveBeenCalledTimes(arrival === "unmeasured input" ? 2 : seek ? 1 : 0);
    if (arrival === "unmeasured input") {
      expect(scrollTimelineToIndex).toHaveBeenLastCalledWith({ index, animated: false, viewPosition: 0.2 });
    }
    expect(scrollTimelineToEnd).not.toHaveBeenCalled();
    // The accepted prompt is near the end. Native scrollToIndex clamps to
    // the bottom without an additional drag from the reader.
    if (arrival === "drag after seek") {
      await act(async () => {
        timelineList!.onScrollBeginDrag!(timelineScrollSample(450, 900));
        timelineList!.onScrollEndDrag!(timelineScrollSample(220, 900));
      });
    }
    if (arrival === "manual drag") return;
    await act(async () => timelineList!.onScroll!(timelineScrollSample(500, 900)));
    await act(async () => timelineList!.onContentSizeChange!(400, 980));
    if (arrival === "fast answer" || arrival === "unmeasured input") {
      expect(scrollTimelineToEnd).toHaveBeenCalledExactlyOnceWith({ animated: false });
      scrollTimelineToIndex.mockClear();
      await act(async () => {
        timelineList!.measureRow(index + 1, 620);
        timelineList!.onContentSizeChange!(400, 1_500);
      });
      expect(scrollTimelineToIndex).toHaveBeenCalledExactlyOnceWith({ index: index + 1, animated: false, viewPosition: 0, viewOffset: 16 });
    } else expect(scrollTimelineToEnd).not.toHaveBeenCalled();
  });

it.each(["own refresh", "reader drag", "other refresh", "replaced list"] as const)(
  "waits for fresh ordinary authority after an accepted send through %s", async (outcome) => {
    vi.useFakeTimers();
    sendFollowSourceKey = "header-before";
    sendFollowPresentationKey = "same-task";
    ordinaryTimelineTransportKey = "same-task-transport";
    const oldPrompt = taskUserInput("old-prompt", "previous-operation", 10n, "Older prompt");
    renderedState = { ...state, live: [oldPrompt] };
    let accept!: (value: boolean) => void;
    const sendResult = new Promise<boolean>(resolve => { accept = resolve; });
    send.mockImplementationOnce(async (draft, observer) => {
      observer?.onProgress?.({ phase: "sending", input: draft, sentAt: 2 });
      return sendResult;
    });
    await mountMeasuredTimelineTail();
    const originalList = timelineList!.instance;
    const bottom = timelineScrollSample(1_200, 1_600), earlier = timelineScrollSample(500, 1_600);
    await act(async () => {
      timelineList!.onScrollBeginDrag!(bottom);
      timelineList!.onScroll!(earlier);
      timelineList!.onScrollEndDrag!(earlier);
    });
    const text = "Follow my accepted input";
    await act(async () => input.onEdit(replaceMobileComposerRange(input.draft, { start: 0, end: input.draft.text.length }, text), input.draft));
    const sendButton = Array.from(host.querySelectorAll("button")).find(button => button.textContent === mobileMessage("en", "composer.send"));
    expect(sendButton).toBeDefined();
    await act(async () => sendButton!.click());
    const observer = send.mock.calls[0]?.[1];
    expect(observer?.operationId).toBe("selected-occurrence");
    expect(observer?.onAcceptedRefresh).toBeTypeOf("function");
    let connectionEpoch = 1;
    await act(async () => {
      observer!.onAcceptedRefresh!(() => connectionEpoch === 2);
      connectionEpoch = 2;
      sendFollowSourceKey = undefined;
      taskRole = undefined;
      renderedState = { ...renderedState, status: "connecting" };
      root.render(taskScreen());
    });
    expect(timelineList!.instance).toBe(originalList);
    expect(scrollTimelineToIndex).not.toHaveBeenCalled();
    if (outcome === "reader drag") await act(async () => {
      timelineList!.onScrollBeginDrag!(earlier);
      timelineList!.onScroll!(timelineScrollSample(250, 1_600));
      timelineList!.onScrollEndDrag!(timelineScrollSample(250, 1_600));
    });
    if (outcome === "other refresh") connectionEpoch++;
    if (outcome === "replaced list") ordinaryTimelineTransportKey = "other-task-transport";
    sendFollowSourceKey = "header-after";
    const queued = create(QueueItemSchema, { queueItemId: "accepted-queue", sessionId: session.sessionId, backendId: session.backendId,
      targetId: session.targetId, sourceId: observer!.operationId, state: QueueItemState.ACCEPTED });
    renderedState = { ...state, live: [oldPrompt], detail: create(SnapshotSchema, { ...state.detail!, queueItems: [queued] }) };
    await act(async () => root.render(taskScreen()));
    if (outcome === "replaced list") expect(timelineList!.instance).not.toBe(originalList);
    else expect(timelineList!.instance).toBe(originalList);
    await act(async () => accept(true));
    expect(scrollTimelineToIndex).not.toHaveBeenCalled();

    scrollTimelineToIndex.mockImplementationOnce(({ index }) => timelineList!.onScrollToIndexFailed!({ index, averageItemLength: 40 }));
    taskRole = "ordinary";
    await act(async () => root.render(taskScreen()));
    expect(scrollTimelineToIndex).toHaveBeenCalledTimes(outcome === "own refresh" ? 1 : 0);
    const echo = taskUserInput("accepted-prompt", observer!.operationId!, 11n, text);
    renderedState = { ...state, live: [oldPrompt, echo, taskAssistantAnswer("fast-answer", 12n)] };
    await act(async () => root.render(taskScreen()));
    expect(timelineList!.data).toContainEqual(expect.objectContaining({ id: echo.eventId, operationId: observer!.operationId }));
    await act(async () => {
      timelineList!.onContentSizeChange!(400, 1_800);
      timelineList!.onContentSizeChange!(400, 1_900);
    });
    if (outcome === "own refresh") {
      expect(scrollTimelineToOffset).toHaveBeenCalledExactlyOnceWith({ offset: 40, animated: false });
      expect(scrollTimelineToIndex.mock.calls).toEqual([[{ index: 1, animated: false, viewPosition: 0.2 }],
        [{ index: 1, animated: false, viewPosition: 0.2 }]]);
    } else expect(scrollTimelineToIndex).not.toHaveBeenCalled();
  });

it.each(["accepted", "reader drag", "new window", "new focus", "unknown"] as const)(
  "adopts the current accepted send from a historic window only while its presentation owns it (%s)", async outcome => {
    sendFollowSourceKey = "anchored-task";
    sendFollowPresentationKey = "same-task";
    ordinaryTimelineTransportKey = "same-task-transport";
    const anchor = taskUserInput("old-anchor", "old-operation", 4n, "Original linked message");
    const anchorWindow = [anchor];
    renderedState = { ...state, window: anchorWindow };
    const originalFocus = { requestId: 1, sessionId: session.sessionId, messageId: anchor.eventId, messageEventId: anchor.eventId };
    let focus: MobileNativeIntentMessageFocus | undefined = originalFocus;
    const consumeFocus = vi.fn((consumed: MobileNativeIntentMessageFocus) => { if (focus === consumed) focus = undefined; });
    let finish!: (accepted: boolean) => void;
    send.mockImplementationOnce(async (draft, observer) => {
      observer?.onProgress?.({ phase: "sending", input: draft, sentAt: 2 });
      return new Promise<boolean>(resolve => { finish = resolve; });
    });
    await act(async () => root.render(taskScreen(focus, consumeFocus)));
    const text = "Show the sent message";
    await act(async () => input.onEdit(replaceMobileComposerRange(input.draft, { start: 0, end: input.draft.text.length }, text), input.draft));
    const sendButton = Array.from(host.querySelectorAll("button")).find(button => button.textContent === mobileMessage("en", "composer.send"));
    expect(sendButton?.disabled).toBe(false);
    await act(async () => sendButton!.click());
    const observer = send.mock.calls[0]![1]!;
    expect(observer.operationId).toBe("selected-occurrence");
    expect(timelineList!.data).toEqual([expect.objectContaining({ id: anchor.eventId })]);
    expect(returnToLatest).not.toHaveBeenCalled();

    if (outcome === "reader drag") await act(async () => timelineList!.onScrollBeginDrag!());
    if (outcome === "new window") renderedState = { ...renderedState, window: [...anchorWindow] };
    if (outcome === "new focus") focus = { ...originalFocus, requestId: 2 };
    await act(async () => root.render(taskScreen(focus, consumeFocus)));
    const latestWindow = renderedState.window;
    const echo = taskUserInput("accepted-input", observer.operationId!, 11n, text);
    const originalList = timelineList!.instance;
    let refreshOwned = false;
    await act(async () => {
      if (outcome !== "unknown") observer.onAcceptedRefresh!(() => refreshOwned);
      if (outcome === "accepted") {
        refreshOwned = true;
        sendFollowSourceKey = undefined;
        taskRole = undefined;
        renderedState = { ...renderedState, status: "connecting" };
        root.render(taskScreen(focus, consumeFocus));
      }
    });
    expect(timelineList!.instance).toBe(originalList);
    await act(async () => {
      sendFollowSourceKey = "refreshed-task";
      taskRole = "ordinary";
      renderedState = { ...renderedState, status: "connected", detail: create(SnapshotSchema, { ...state.detail!,
        timeline: [taskUserInput("recent-input", "recent-operation", 10n, "Recent message"), echo,
          taskUserInput("independent-input", "independent-operation", 12n, "A message from another client")] }) };
      root.render(taskScreen(focus, consumeFocus));
    });
    await act(async () => {
      finish(outcome !== "unknown");
    });

    const acceptedSeeks = scrollTimelineToIndex.mock.calls.filter(([args]) => args.viewPosition === 0.2);
    if (outcome === "accepted") {
      expect(returnToLatest).toHaveBeenCalledOnce();
      expect(consumeFocus).toHaveBeenCalledExactlyOnceWith(originalFocus);
      expect(renderedState.window).toBeUndefined();
      expect(timelineList!.data).toContainEqual(expect.objectContaining({ id: echo.eventId, text, operationId: observer.operationId }));
      expect(acceptedSeeks).toEqual([[{ index: 1, animated: false, viewPosition: 0.2 }]]);
    } else {
      expect(returnToLatest).not.toHaveBeenCalled();
      expect(consumeFocus).not.toHaveBeenCalled();
      expect(renderedState.window).toBe(latestWindow);
      expect(timelineList!.data).toEqual([expect.objectContaining({ id: anchor.eventId })]);
      expect(acceptedSeeks).toEqual([]);
    }
  });

function homeBodyAnchor() {
  sendFollowSourceKey = "task-source";
  const prompt = taskUserInput("matched-event", "matched-operation", 10n, "Original body hit");
  renderedState = { ...state, live: [prompt], historyEnd: false };
  const target = projectMobileHomeSearchMessageFocus(renderedState, { sessionId: session.sessionId, eventId: prompt.eventId }, -1)!;
  return { ...target, homeSourceKey: JSON.stringify(["profile", null, null]), homeTaskSourceKey: sendFollowSourceKey };
}

it("anchors a measured message focus near the top and bounds animation and reflow by the readable viewport", () => {
  vi.useFakeTimers();
  const focus = new MobileMessageFocus(), correct = vi.fn();
  expect(focus.start("first", "a", correct)).toEqual({ animated: false, viewPosition: 0, viewOffset: 16 });
  focus.scroll(100, 400, 4_000);
  focus.measure("a", 732, 1_500);
  expect(focus.start("reduced", "a", correct)?.animated).toBe(false);
  focus.reducedMotion = false;
  expect(focus.start("near", "a", correct)).toEqual({ animated: true, viewPosition: 0, viewOffset: 32 });
  focus.measure("a", 733, 1_500);
  vi.advanceTimersToNextFrame();
  expect(correct).not.toHaveBeenCalled();
  expect(focus.start("far", "a", correct)?.animated).toBe(false);
  focus.scroll(701, 400, 4_000);
  focus.measure("a", 735, 1_500);
  vi.advanceTimersToNextFrame();
  expect(correct).not.toHaveBeenCalled();
  focus.measure("a", 766, 1_600);
  focus.measure("a", 768, 1_600);
  vi.advanceTimersToNextFrame();
  expect(correct).toHaveBeenCalledExactlyOnceWith(736);
  focus.resize(800, 1_390);
  vi.advanceTimersToNextFrame();
  expect(focus.lead).toBe(48);
  expect(correct).toHaveBeenLastCalledWith(590);
  focus.scroll(590, 800, 1_390);
  vi.advanceTimersByTime(1_801);
  focus.measure("a", 420, 50);
  vi.advanceTimersToNextFrame();
  expect(correct).toHaveBeenCalledTimes(2);
  expect(focus.start("different", "unmeasured", correct)?.animated).toBe(false);
  focus.measure("unmeasured", 400, 500);
  focus.cancel("different");
  vi.advanceTimersToNextFrame();
  expect(focus.start("different", "unmeasured", correct)).toBeUndefined();
  expect(correct).toHaveBeenCalledTimes(2);
});

it("keeps measured message focus across prolonged reflow, then releases after thirty aligned frames", () => {
  vi.useFakeTimers();
  const focus = new MobileMessageFocus(), correct = vi.fn();
  focus.reducedMotion = false;
  focus.scroll(100, 400, 4_000);
  focus.measure("a", 532, 50);
  expect(focus.start("near", "a", correct)?.animated).toBe(true);
  focus.scroll(500, 400, 4_000);
  for (let frame = 1; frame <= 124; frame++) {
    focus.measure("a", 532 + frame * 10, 50);
    vi.advanceTimersToNextFrame();
  }
  expect(correct).toHaveBeenCalledTimes(124);
  expect(correct).toHaveBeenLastCalledWith(1740);
  focus.scroll(1740, 400, 4_000);
  for (let frame = 0; frame <= 30; frame++) vi.advanceTimersToNextFrame();
  focus.measure("a", 1872, 60);
  vi.advanceTimersToNextFrame();
  expect(correct).toHaveBeenCalledTimes(124);
  expect(focus.start("next", "a", correct)?.animated).toBe(true);
  focus.settled();
  vi.advanceTimersToNextFrame();
  expect(correct).toHaveBeenLastCalledWith(1840);
  focus.cancel();
});

it("retries a rejected measured message focus every eight unchanged frames and releases at sixty", () => {
  vi.useFakeTimers();
  const focus = new MobileMessageFocus(), correct = vi.fn();
  focus.scroll(0, 400, 4_000);
  focus.measure("a", 532, 50);
  focus.start("first", "a", correct);
  for (let frame = 0; frame <= 60; frame++) {
    vi.advanceTimersToNextFrame();
    expect(correct).toHaveBeenCalledTimes(1 + Math.floor(frame / 8));
  }
  focus.measure("a", 602, 50);
  vi.advanceTimersToNextFrame();
  expect(correct).toHaveBeenCalledTimes(8);
});

it("waits for new history under measured message focus and stops all correction after ten seconds", () => {
  vi.useFakeTimers();
  const focus = new MobileMessageFocus(), correct = vi.fn();
  focus.scroll(0, 400, 600);
  focus.measure("a", 532, 50);
  let loading = true;
  const load = vi.fn(() => loading);
  focus.start("first", "a", correct, load);
  vi.advanceTimersToNextFrame();
  expect(load).toHaveBeenCalledWith(true);
  expect(correct).toHaveBeenLastCalledWith(200);
  focus.scroll(200, 400, 600);
  vi.advanceTimersByTime(2_500);
  loading = false;
  focus.content(1_200);
  vi.advanceTimersToNextFrame();
  expect(load).toHaveBeenLastCalledWith(false);
  expect(correct).toHaveBeenLastCalledWith(500);
  loading = true;
  focus.content(700);
  vi.advanceTimersByTime(7_500);
  correct.mockClear();
  focus.measure("a", 300, 50);
  vi.advanceTimersToNextFrame();
  expect(correct).not.toHaveBeenCalled();
});

it.each(["drag", "background", "return to foreground", "replace", "retry"] as const)("keeps a measured message focus retry on its original task until %s", async reason => {
  vi.useFakeTimers();
  const first = homeBodyAnchor();
  await act(async () => root.render(taskScreen()));
  await act(async () => timelineList!.onScroll!(timelineScrollSample(60, 1_500)));
  scrollTimelineToIndex.mockImplementationOnce(({ index }) => timelineList!.onScrollToIndexFailed!({ index, averageItemLength: 80 }));
  await act(async () => root.render(taskScreen(first)));
  await act(async () => vi.advanceTimersByTimeAsync(32));
  const options = { index: 0, viewPosition: 0, viewOffset: 32, animated: false };
  expect(scrollTimelineToIndex).toHaveBeenCalledExactlyOnceWith(options);
  expect(scrollTimelineToOffset).toHaveBeenCalledExactlyOnceWith({ offset: 0, animated: false });
  if (reason === "drag") await act(async () => timelineList!.onScrollBeginDrag!());
  if (reason === "background") nativeAppState.currentState = "background";
  if (reason === "return to foreground") await act(async () => {
    changeNativeAppStatus("background");
    changeNativeAppStatus("active");
  });
  if (reason === "replace") sendFollowSourceKey = "retired";
  await act(async () => vi.advanceTimersByTimeAsync(120));
  expect(scrollTimelineToIndex).toHaveBeenCalledTimes(reason === "retry" ? 2 : 1);
  expect(scrollTimelineToIndex).toHaveBeenLastCalledWith(options);
});

it("releases only the located home body request after its highlight and restores ordinary prepend anchoring", async () => {
  vi.useFakeTimers();
  const first = homeBodyAnchor();
  const replacement = { ...first, requestId: -2 };
  const consume = vi.fn((focus: MobileNativeIntentMessageFocus) => { if (focus === replacement) root.render(taskScreen()); });
  await act(async () => root.render(taskScreen(first, consume)));
  await act(async () => { vi.advanceTimersByTime(100); });
  expect(scrollTimelineToIndex).toHaveBeenCalledWith({ index: 0, animated: false, viewPosition: 0, viewOffset: 16 });
  const visible = { item: timelineList!.data[0], isViewable: true };
  await act(async () => timelineList!.onViewableItemsChanged({ viewableItems: [visible] }));
  await act(async () => { vi.advanceTimersByTime(900); });
  await act(async () => root.render(taskScreen(replacement, consume)));
  await act(async () => { vi.advanceTimersByTime(100); });
  await act(async () => timelineList!.onViewableItemsChanged({ viewableItems: [visible] }));
  await act(async () => { vi.advanceTimersByTime(2_899); });
  expect(consume).not.toHaveBeenCalled();
  expect(timelineList!.maintainVisibleContentPosition).toBeUndefined();
  await act(async () => { vi.advanceTimersByTime(1); });
  expect(consume).toHaveBeenCalledOnce();
  expect(consume.mock.calls[0]![0]).toBe(replacement);
  expect(timelineList!.maintainVisibleContentPosition).toEqual({ minIndexForVisible: 1 });
  scrollTimelineToIndex.mockClear();
  renderedState = { ...renderedState, older: [taskUserInput("older", "older-operation", 2n, "Earlier page")] };
  await act(async () => root.render(taskScreen()));
  await act(async () => { vi.advanceTimersByTime(100); });
  expect(scrollTimelineToIndex).not.toHaveBeenCalled();
  expect(scrollTimelineToEnd).not.toHaveBeenCalled();
  expect(returnToLatest).not.toHaveBeenCalled();
});

it.each(["unseen", "different event", "external link", "manual window", "changed owner", "changed task", "background"] as const)(
  "keeps the task anchor when the home receipt does not own it (%s)", async reason => {
    vi.useFakeTimers();
    const home = homeBodyAnchor();
    const focus = reason === "external link" ? { requestId: 1, sessionId: home.sessionId, messageId: home.messageId,
      messageEventId: home.messageEventId } : home;
    const consume = vi.fn();
    await act(async () => root.render(taskScreen(focus, consume)));
    await act(async () => { vi.advanceTimersByTime(100); });
    const row = timelineList!.data[0] as object;
    const item = reason === "different event" ? { ...row, eventId: "older-event" } : row;
    await act(async () => timelineList!.onViewableItemsChanged({ viewableItems: [{ item, isViewable: reason !== "unseen" }] }));
    if (reason === "manual window") {
      renderedState = { ...renderedState, window: renderedState.live };
      await act(async () => root.render(taskScreen(focus, consume)));
    }
    if (reason === "changed owner") sendFollowSourceKey = "new-source";
    if (reason === "changed task") renderedState = { ...renderedState, selectedId: "other" };
    if (reason === "background") nativeAppState.currentState = "background";
    await act(async () => { vi.advanceTimersByTime(3_000); });
    expect(consume).not.toHaveBeenCalled();
    expect(returnToLatest).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

function timelineScrollSample(y: number, height: number): TimelineScrollSample {
  return { nativeEvent: { contentOffset: { y }, contentSize: { height }, layoutMeasurement: { height: 400 } } };
}

it("loads earlier history on an upward drag near the top and keeps native prepend anchoring on the ordinary list", async () => {
  vi.useFakeTimers();
  sendFollowSourceKey = "task-source";
  const prompt = taskUserInput("prompt", "prompt-operation", 10n, "Current window");
  const firstPage = taskUserInput("first-page", "first-page-operation", 2n, "Older history");
  renderedState = { ...state, live: [prompt], historyEnd: false };
  let completePage!: () => void;
  loadEarlier.mockImplementationOnce(async () => {
    renderedState = { ...renderedState, historyBusy: true };
    await new Promise<void>(resolve => { completePage = resolve; });
    renderedState = { ...renderedState, historyBusy: false, older: [firstPage],
      before: create(EventCursorSchema, { opaqueToken: "older-cursor", generation: 1n, sequence: 2n }) };
  });
  await mountMeasuredTimelineTail();
  expect(timelineList!.maintainVisibleContentPosition).toEqual({ minIndexForVisible: 1 });
  const nearTop = timelineScrollSample(130, 1_600);
  await act(async () => timelineList!.onScroll!(nearTop));
  expect(loadEarlier).not.toHaveBeenCalled();
  await act(async () => {
    timelineList!.onScrollBeginDrag!(timelineScrollSample(700, 1_600));
    timelineList!.onScroll!(nearTop);
    timelineList!.onScroll!(timelineScrollSample(75, 1_600));
    timelineList!.onScrollEndDrag!(nearTop);
  });
  expect(loadEarlier).toHaveBeenCalledOnce();
  await act(async () => { completePage(); });
  await act(async () => root.render(taskScreen()));
  await act(async () => timelineList!.onContentSizeChange!(400, 1_900));
  expect(timelineList!.data).toContainEqual(expect.objectContaining({ id: "first-page" }));
  expect(scrollTimelineToEnd).not.toHaveBeenCalled();

  await act(async () => {
    timelineList!.onScrollBeginDrag!(timelineScrollSample(0, 1_900));
    timelineList!.onScrollEndDrag!(timelineScrollSample(0, 1_900));
  });
  expect(loadEarlier).toHaveBeenCalledTimes(2);

  renderedState = { ...renderedState, window: [firstPage] };
  await act(async () => root.render(taskScreen()));
  expect(timelineList!.maintainVisibleContentPosition).toBeUndefined();
  await act(async () => timelineList!.onScrollBeginDrag!(timelineScrollSample(0, 1_900)));
  expect(loadEarlier).toHaveBeenCalledTimes(2);
});

it.each(["drag", "native scroll"] as const)("holds a prepend after measured message focus expires during a %s", async motion => {
  vi.useFakeTimers();
  sendFollowSourceKey = "task-source";
  const first = taskUserInput("first", "first-operation", 4n, "First visible message");
  const last = taskUserInput("last", "last-operation", 5n, "A newer row");
  const prior = taskUserInput("prior", "prior-operation", 2n, "Older page");
  const target = { requestId: 1, sessionId: session.sessionId, messageId: first.eventId, messageEventId: first.eventId };
  renderedState = { ...state, window: [first], windowHasNewer: true };
  await act(async () => root.render(taskScreen(motion === "drag" ? target : undefined)));
  await act(async () => vi.advanceTimersByTimeAsync(30));
  const scroll = (y: number) => timelineScrollSample(y, 3_000);
  await act(async () => {
    if (motion === "drag") timelineList!.onScrollBeginDrag!(scroll(800));
    timelineList!.onScroll!(scroll(600));
  });
  renderedState = { ...renderedState, window: [first, last] };
  await act(async () => root.render(taskScreen(motion === "drag" ? target : undefined)));
  expect(host.textContent).toContain("A newer row");
  renderedState = { ...renderedState, window: [prior, first, last], historyEnd: true };
  await act(async () => root.render(taskScreen()));
  expect(host.textContent).not.toContain("Older page");
  if (motion === "drag") await act(async () => {
    timelineList!.onScrollEndDrag!(scroll(560));
    timelineList!.onMomentumScrollBegin!();
    await vi.advanceTimersByTimeAsync(300);
  });
  for (const y of [500, 300, 100, 0]) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
      timelineList!.onScroll!(scroll(y));
    });
    expect(host.textContent).not.toContain("Older page");
  }
  if (motion === "drag") await act(async () => timelineList!.onMomentumScrollEnd!(scroll(0)));
  await act(async () => vi.advanceTimersByTimeAsync(300));
  expect(host.textContent).toContain("Older page");
  expect(timelineList!.maintainVisibleContentPosition).toEqual({ minIndexForVisible: 1 });
  expect(scrollTimelineToEnd).not.toHaveBeenCalled();
});

it.each(["focus", "owner", "reset"] as const)("retires held rows immediately for a new %s during measured message focus", async change => {
  vi.useFakeTimers();
  sendFollowSourceKey = "task-source";
  const first = taskUserInput("first", "first-operation", 4n, "First visible message");
  const prior = taskUserInput("prior", "prior-operation", 2n, "Older page");
  renderedState = { ...state, window: [first], windowHasNewer: true };
  await act(async () => root.render(taskScreen()));
  await act(async () => timelineList!.onScrollBeginDrag!(timelineScrollSample(600, 3_000)));
  renderedState = { ...renderedState, window: [prior, first] };
  await act(async () => root.render(taskScreen()));
  expect(host.textContent).not.toContain("Older page");
  if (change === "owner") sendFollowSourceKey = "another-task-source";
  if (change === "reset") renderedState = { ...renderedState, window: undefined };
  await act(async () => root.render(taskScreen(change === "focus"
    ? { requestId: 2, sessionId: session.sessionId, messageId: prior.eventId, messageEventId: prior.eventId } : undefined)));
  if (change === "reset") expect(host.textContent).not.toContain("First visible message");
  else expect(host.textContent).toContain("Older page");
});

it("requests each clipped page once under measured message focus and stops fetching after a drag", async () => {
  const anchor = taskUserInput("linked", "linked-operation", 4n, "Linked old message");
  const middle = taskUserInput("middle", "middle-operation", 10n, "Middle reply");
  const latest = taskUserInput("latest", "latest-operation", 30n, "Latest message");
  const detail = create(SnapshotSchema, { ...state.detail!, timeline: [latest] });
  renderedState = { ...state, detail, window: [anchor], windowHasNewer: true, historyEnd: false };
  const target = { requestId: 1, sessionId: session.sessionId, messageId: anchor.eventId, messageEventId: anchor.eventId };
  vi.useFakeTimers();
  const start = vi.spyOn(MobileMessageFocus.prototype, "start");
  try {
    await act(async () => root.render(taskScreen(target)));
    await act(async () => vi.advanceTimersByTimeAsync(30));
    const layout = start.mock.contexts[0];
    if (!(layout instanceof MobileMessageFocus)) throw new Error("Missing mounted task focus.");
    await act(async () => timelineList!.onScroll!(timelineScrollSample(0, 600)));
    layout.measure(anchor.eventId, 500, 60);
    await act(async () => vi.advanceTimersByTimeAsync(160));
    expect(loadNewer).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal));
    expect(scrollTimelineToOffset).toHaveBeenCalledWith({ offset: 200, animated: false });
    await act(async () => timelineList!.onScrollBeginDrag!());
    renderedState = { ...renderedState, window: [anchor, middle] };
    await act(async () => root.render(taskScreen(target)));
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(loadNewer).toHaveBeenCalledTimes(1);
    expect(returnToLatest).not.toHaveBeenCalled();
  } finally { start.mockRestore(); }
});

it("reads newer history at the end of a linked window without returning to latest", async () => {
  const anchor = taskUserInput("linked", "linked-operation", 4n, "Linked old message");
  const middle = taskUserInput("middle", "middle-operation", 10n, "Middle reply");
  const latest = taskUserInput("latest", "latest-operation", 30n, "Latest message");
  const detail = create(SnapshotSchema, { ...state.detail!, timeline: [latest] });
  renderedState = { ...state, detail, window: [anchor], windowHasNewer: true, historyEnd: false };
  loadNewer.mockImplementationOnce(async () => {
    renderedState = { ...renderedState, window: [anchor, middle], windowHasNewer: true };
  }).mockImplementationOnce(async () => {
    renderedState = { ...renderedState, window: [anchor, middle, latest], windowHasNewer: false };
  });
  const newerButton = () => Array.from(host.querySelectorAll("button"))
    .find(button => button.getAttribute("aria-label") === mobileMessage("en", "task.loadNewer"));
  const focus = { requestId: 1, sessionId: session.sessionId, messageId: anchor.eventId, messageEventId: anchor.eventId };
  vi.useFakeTimers();
  await act(async () => root.render(taskScreen(focus)));
  await act(async () => vi.advanceTimersByTimeAsync(30));
  const list = timelineList!.instance;
  expect(timelineList!.data).toEqual([expect.objectContaining({ id: anchor.eventId, text: "Linked old message" })]);
  expect(scrollTimelineToIndex).toHaveBeenCalledExactlyOnceWith({ index: 0, animated: false, viewPosition: 0, viewOffset: 16 });
  expect(newerButton()?.disabled).toBe(false);

  await act(async () => { newerButton()!.click(); newerButton()!.click(); });
  await act(async () => root.render(taskScreen(focus)));
  expect(loadNewer).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal));
  expect(timelineList!.data).toEqual([
    expect.objectContaining({ id: anchor.eventId, text: "Linked old message" }),
    expect.objectContaining({ id: middle.eventId, text: "Middle reply" })
  ]);
  expect(timelineList!.instance).toBe(list);

  await act(async () => newerButton()!.click());
  await act(async () => root.render(taskScreen(focus)));
  expect(loadNewer).toHaveBeenCalledTimes(2);
  expect(timelineList!.data).toEqual([anchor, middle, latest].map(item => expect.objectContaining({ id: item.eventId })));
  expect(timelineList!.instance).toBe(list);
  expect(newerButton()).toBeUndefined();
  expect(returnToLatest).not.toHaveBeenCalled();
  expect(scrollTimelineToIndex).toHaveBeenCalledOnce();
  expect(scrollTimelineToEnd).not.toHaveBeenCalled();
});

it("copies the adopted Pi entry from the message menu after withholding the temporary link", async () => {
  sendFollowSourceKey = "task-source";
  const saved = [{ profileId: "profile", origin: "https://node.example", serverId: "node", connectionId: "connection",
    deviceId: "phone", displayName: "Node", credentialState: "available" as const, automatic: false, pendingOperations: [] }];
  const identity = { sessionId: session.sessionId, backendId: "pi", targetId: session.targetId, runId: "run", generation: 1n };
  const running = create(SnapshotSchema, { sessions: [create(SessionSchema, { ...session, backendId: "pi", state: SessionState.RUNNING })] });
  const answer = create(EventSchema, {
    eventId: "temporary-completion", identity, cursor: { generation: 1n, sequence: 3n },
    payload: { kind: { case: "messageCompleted", value: { messageId: "temporary-completion", role: MessageRole.ASSISTANT,
      blocks: [{ content: { case: "text", value: "A Pi reply" } }] } } },
    pi: { payload: { case: "messageLifecycle", value: { kind: PiMessageLifecycleKind.MESSAGE_END } } }
  });
  renderedState = { ...state, saved, owner: running, detail: running, live: [answer] };
  const more = () => Array.from(host.querySelectorAll("button")).find(button => button.getAttribute("aria-label")
    === mobileMessage("en", "task.moreFor", { name: "Assistant" }));
  await act(async () => root.render(taskScreen()));
  await act(async () => more()!.click());
  expect(taskMessageActions?.items.map(item => item.id)).toContain("copy-text");
  expect(taskMessageActions?.items.map(item => item.id)).not.toContain("copy-link");
  await act(async () => taskMessageActions!.onAction("copy-link"));
  expect(writeClipboard).not.toHaveBeenCalled();

  const completed = answer.payload!.kind;
  if (completed.case !== "messageCompleted") throw new Error("Expected an assistant completion.");
  const adopted = create(EventSchema, { ...answer, eventId: "adopted-completion",
    cursor: create(EventCursorSchema, { generation: 1n, sequence: 8n }),
    payload: create(EventPayloadSchema, { kind: { case: "messageCompleted", value: { ...completed.value, messageId: "native-entry",
      nativeIdentity: create(NativeMessageIdentitySchema, { entryId: "native-entry" }) } } }) });
  const settled = create(SnapshotSchema, { ...running,
    sessions: [create(SessionSchema, { ...running.sessions[0]!, state: SessionState.IDLE })], timeline: [adopted] });
  renderedState = { ...state, saved, owner: settled, detail: settled };
  await act(async () => root.render(taskScreen()));
  await act(async () => more()!.click());
  expect(taskMessageActions?.items.map(item => item.id)).toContain("copy-link");
  await act(async () => taskMessageActions!.onAction("copy-link"));
  expect(writeClipboard).toHaveBeenCalledExactlyOnceWith("joko://task/session?message=native-entry&event=adopted-completion&server=node");
});

it("opens the actual message menu's Side Chat with the complete current reply quoted", async () => {
  sideChatAvailable = true;
  sendFollowSourceKey = "task-source";
  const answer = create(EventSchema, { eventId: "reply-event", identity: { sessionId: "session" }, cursor: { generation: 1n, sequence: 1n },
    payload: { kind: { case: "messageCompleted", value: { messageId: "reply", role: MessageRole.ASSISTANT,
      blocks: [{ content: { case: "text", value: "Use this complete answer." } }] } } } });
  renderedState = { ...state, live: [answer] };
  await act(async () => root.render(taskScreen()));
  const more = Array.from(host.querySelectorAll("button")).find(button => button.getAttribute("aria-label")
    === mobileMessage("en", "task.moreFor", { name: "Assistant" }));
  await act(async () => more!.click());
  expect(taskMessageActions?.items.map(item => item.id)).toContain("side-chat");
  await act(async () => taskMessageActions!.onAction("side-chat"));
  expect(openSideChat).toHaveBeenCalledExactlyOnceWith("side-owner", expect.objectContaining({
    atoms: [expect.objectContaining({ kind: "quote", sourceMessageId: "reply", sourceEventId: "reply-event", text: "Use this complete answer." })]
  }));
  expect(select).toHaveBeenCalledExactlyOnceWith("side-child");
  expect(send).not.toHaveBeenCalled();
});

it.each(["same request", "resolved while reconnecting"] as const)("retains the original question draft across a transient empty task (%s)", async outcome => {
  const generation = 7n;
  const runtimeSession = create(SessionSchema, { ...session, nativeBinding: create(NativeSessionBindingSchema, { runtimeGeneration: generation }) });
  const question = create(InteractionSchema, {
    interactionId: `question-${outcome}`, sessionId: session.sessionId, backendId: session.backendId, targetId: session.targetId,
    kind: InteractionKind.QUESTION, state: InteractionState.PENDING, generation, version: { generation, revision: { value: 3n } },
    request: { case: "question", value: { fields: [{ fieldId: "summary", label: "Summary", required: true,
      input: { case: "text", value: {} } }] } }
  });
  const snapshot = create(SnapshotSchema, { sessions: [runtimeSession], interactions: [question] });
  const identity = mobileInteractionDraftIdentity(state.activeProfileId, question)!;
  const draft = { kind: "question", fieldIndex: 0, answers: { summary: { kind: "text", value: "Keep this unsent answer" } } } as const;
  renderedState = { ...state, owner: snapshot, detail: snapshot };
  await act(async () => root.render(taskScreen()));
  expect(interactionSheet.interactions).toEqual([question]);
  expect(interactionSheet.speakerFilter).toBe(true);
  interactionDrafts.save(identity, draft);
  await interactionDrafts.flush(identity);

  for (const status of ["connecting", "offline", "connected"] as const) {
    renderedState = { ...renderedState, status, detail: undefined };
    await act(async () => root.render(taskScreen()));
    expect(interactionSheet.interactions).toEqual([]);
    expect(interactionSheet.visible).toBe(false);
    await expect(new MobileInteractionDraftStore(drafts.driver).read(identity)).resolves.toEqual(draft);
  }

  const returned = outcome === "same request" ? snapshot : create(SnapshotSchema, { ...snapshot,
    interactions: [create(InteractionSchema, { ...question, state: InteractionState.RESOLVED })] });
  renderedState = { ...renderedState, status: "connected", owner: returned, detail: returned };
  await act(async () => root.render(taskScreen()));
  await interactionDrafts.flush(identity);
  expect(interactionSheet.interactions).toEqual(outcome === "same request" ? [question] : []);
  expect(interactionSheet.visible).toBe(outcome === "same request");
  await expect(new MobileInteractionDraftStore(drafts.driver).read(identity)).resolves.toEqual(outcome === "same request" ? draft : null);
  await interactionDrafts.clear(identity);
});

it("renders a single resolved plan review with its decision, feedback and original summary", async () => {
  const identity = { sessionId: session.sessionId, backendId: "claude-code", targetId: session.targetId, generation: 1n,
    runId: "run", attemptId: "attempt" };
  const review = create(InteractionSchema, { ...identity, interactionId: "review", kind: InteractionKind.PLAN_REVIEW, state: InteractionState.RESOLVED,
    request: { case: "planReview", value: { title: "Review the proposed plan", markdown: "1. Prepare\n2. Test\n3. Verify\n4. Publish",
      allowedDecisions: [PlanReviewDecisionKind.EXECUTE, PlanReviewDecisionKind.REFINE] } },
    resolution: { decision: { case: "planReview", value: { decision: PlanReviewDecisionKind.REFINE, feedback: "Cover reconnect before publishing." } } }
  });
  const observed = (eventId: string, sequence: bigint, interaction = review) => create(EventSchema, {
    eventId, identity, cursor: { generation: 1n, sequence }, payload: { kind: { case: "interactionChanged", value: { interaction } } }
  });
  const detail = create(SnapshotSchema, { ...state.detail!, sessions: [create(SessionSchema, { ...session, backendId: identity.backendId })],
    timeline: [observed("request", 2n), observed("resolution", 3n)] });
  renderedState = { ...state, detail };
  await act(async () => root.render(taskScreen()));
  expect(timelineList!.data).toHaveLength(1);
  expect(host.textContent).toContain(mobileMessage("en", "interaction.plan.refine"));
  expect(host.textContent).toContain("Cover reconnect before publishing.");
  expect(host.textContent).toContain("1. Prepare\n2. Test\n3. Verify\n…");
  expect(interactionSheet.visible).toBe(false);

  const foreign = create(InteractionSchema, { ...review, sessionId: "other-session" });
  const otherBackend = create(InteractionSchema, { ...review, backendId: "codex" });
  const otherEvent = create(EventSchema, { ...observed("other-backend", 5n, otherBackend),
    identity: create(EventIdentitySchema, { ...identity, backendId: "codex" }) });
  renderedState = { ...state, detail: create(SnapshotSchema, { ...detail, timeline: [observed("foreign", 4n, foreign), otherEvent] }) };
  await act(async () => root.render(taskScreen()));
  expect(host.textContent).not.toContain("Cover reconnect before publishing.");
});

async function mountMeasuredTimelineTail(): Promise<void> {
  await act(async () => root.render(taskScreen()));
  await act(async () => {
    timelineList!.onContentSizeChange!(400, 1_600);
    timelineList!.onScroll!(timelineScrollSample(1_200, 1_600));
  });
  expect(scrollTimelineToEnd).toHaveBeenCalledWith({ animated: false });
  scrollTimelineToEnd.mockClear();
}

function timelineLatestButton(): HTMLButtonElement | undefined {
  return Array.from(host.querySelectorAll("button")).find(button => button.getAttribute("aria-label") === mobileMessage("en", "task.returnLatest"));
}

function changeNativeAppStatus(status: NativeAppStatus): void {
  nativeAppState.currentState = status;
  for (const listener of appStateListeners) listener(status);
}

function taskAssistantDelta(eventId: string, sequence: bigint, delta: string) {
  return create(EventSchema, { eventId, identity: { sessionId: "session" }, cursor: { generation: 1n, sequence },
    payload: { kind: { case: "textDelta", value: { messageId: "streaming-reply", delta } } } });
}

function taskAssistantAnswer(eventId: string, sequence: bigint, messageId = eventId) {
  return create(EventSchema, { eventId, identity: { sessionId: "session" }, cursor: { generation: 1n, sequence },
    payload: { kind: { case: "messageCompleted", value: { messageId, role: MessageRole.ASSISTANT,
      blocks: [{ content: { case: "text", value: "A complete answer" } }] } } } });
}

function taskUserInput(eventId: string, operationId: string, sequence: bigint, text: string) {
  return create(EventSchema, { eventId, identity: { sessionId: "session", operationId }, cursor: { generation: 1n, sequence },
    payload: { kind: { case: "messageStarted", value: { messageId: eventId, role: MessageRole.USER, userInputAccepted: true,
      userInput: { parts: [{ content: { case: "text", value: text } }] } } } } });
}

it("mounts owner input handoff above the actual composer and removes it when its task connection retires", async () => {
  activeInputHandoffApi = { ownerKey: "current-native-owner", sessionId: "session", deviceId: "phone", isCurrent: () => current, ownsSharedQrFile: () => current,
    list: async () => [], decide: async () => true, submit: async () => true, openLiveView: vi.fn(), picture: async () => ({ mime: "image/jpeg", width: 1, height: 1, data: "/9j/" }) };
  await render(false);
  const panel = host.querySelector('[data-input-handoff-owner="current-native-owner"]'), composer = host.querySelector('[data-input="composer"]');
  expect(panel).not.toBeNull(); expect(composer).not.toBeNull(); expect(panel!.compareDocumentPosition(composer!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  const window = { requestId: "input", peer: { targetDeviceId: "mac" }, isCurrent: () => current } as import("./mobile-input-handoff").MobileInputHandoffWindow;
  inputWindowAction!(window);
  expect(openInputWindow).toHaveBeenCalledExactlyOnceWith("mac", window);
  renderedState = { ...state, status: "offline" }; await render(false); expect(host.querySelector("[data-input-handoff-owner]")).toBeNull();
  expect(send).not.toHaveBeenCalled();
});

it("opens the actual Context collaboration form, creates a waiting worker, and keeps the lead composer", async () => {
  activeCollaborationApi = { ownerKey: "team-source", sessionId: "session", generation: 7n, profileId: "profile", writable: true, initialTargetId: "target",
    targets: [{ id: "target", name: "Project", backendId: "backend", backendName: "Backend", models: [], permissionModes: [PermissionMode.ASK], canSetEffort: false, canSetFastMode: false }],
    load: vi.fn(async () => ({ role: "ordinary" })), restore: vi.fn(async () => undefined), enable: vi.fn(async () => ({ role: "lead" })) } as unknown as MobileCollaborationApi;
  await render(false); await act(async () => header.actions.find(action => action.id === "context")!.onPress());
  expect(contextSheet.visible).toBe(true); await act(async () => contextSheet.onCollaboration!());
  const button = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(value => value.getAttribute("aria-label") === "Enable collaboration");
  expect(button).toBeDefined(); await act(async () => button!.click());
  expect(activeCollaborationApi.enable).toHaveBeenCalledWith({ role: "developer", targetId: "target", initialTask: "", permissionMode: PermissionMode.ASK, followDefault: true }, expect.any(AbortSignal));
  expect(drafts.readSync(identity)?.text).toBe("/an arguments"); expect(send).not.toHaveBeenCalled();
});

it("renders the actual worker conversation read-only with a return to its original lead", async () => {
  taskRole = "worker"; activeCollaborationApi = { ownerKey: "worker-source", sessionId: "session", restore: vi.fn(async () => undefined),
    load: vi.fn(async () => ({ role: "worker" })), openLead: vi.fn() } as unknown as MobileCollaborationApi;
  await act(async () => root.render(createElement(TaskScreen, { colors, state, locale: "en", onBack() {}, onHome() {}, onNew() {}, onFiles() {}, onOpenPartnerThread: openPrivateThread, onRemoteDesktop() {}, focusComposer: false, onComposerFocused() {}, onOpenDerivationOrigin: async () => false })));
  expect(host.textContent).toContain("Worker conversations are read-only"); expect(host.textContent).not.toContain("Send input");
  const back = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(value => value.getAttribute("aria-label") === "Return to lead");
  expect(back).toBeDefined(); await act(async () => back!.click()); expect(activeCollaborationApi.openLead).toHaveBeenCalledOnce();
  expect(header.detailsOnly).toBe(true); expect(send).not.toHaveBeenCalled();
});

it.each([false, true])("opens the actual Context objective and consumes its exact source draft only before retirement=%s", async retired => {
  activeObjectiveApi = { ownerKey: "objective-source", sessionId: "session", generation: 7n, writable: true,
    restore: vi.fn(async () => undefined) } as unknown as MobileObjectiveApi;
  await render(false);
  await act(async () => header.actions.find(action => action.id === "context")!.onPress());
  expect(contextSheet.visible).toBe(true); expect(contextSheet.objectiveApi).toBe(activeObjectiveApi);
  await act(async () => contextSheet.onObjective!());
  expect(objectiveSheet.visible).toBe(true); expect(objectiveSheet.initialText).toBe("/an arguments");
  const accept = objectiveSheet.onSaved!;
  if (retired) activeObjectiveApi = { ...activeObjectiveApi, ownerKey: "replacement-generation" };
  await act(async () => accept({ text: "Reach the result" }));
  expect(drafts.readSync(identity)?.text ?? "").toBe(retired ? "/an arguments" : "");
  expect(input.draft.text).toBe(retired ? "/an arguments" : ""); expect(send).not.toHaveBeenCalled();
});

it("opens the actual Task private source pill with a fresh current peer and keeps incoming private bodies hidden", async () => {
  activePartner = { ...peer, partnerId: "ada", displayName: "Ada", canonicalSessionId: "session" };
  const origin = { messageId: "private-message", threadId: "private-thread", senderPartnerId: "bea",
    recipientPartnerId: "ada", senderDisplayName: "Historical Bea" };
  renderedState = { ...state, live: [create(EventSchema, { eventId: "private-input",
    identity: { sessionId: "session" }, cursor: { generation: 1n, sequence: 1n, opaqueToken: "cursor" },
    payload: { kind: { case: "messageStarted", value: { messageId: "private-message", role: MessageRole.USER,
      userInputAccepted: true, partnerPrivateOrigin: origin,
      userInput: { parts: [{ content: { case: "text", value: "Original private prompt must stay hidden" } }] } } } } })] };
  await render(false);
  const button = host.querySelector<HTMLButtonElement>('[aria-label="Received from Current Bea"]');
  expect(button).not.toBeNull(); expect(privateDirectory).toHaveBeenCalledOnce();
  expect(host.textContent).not.toContain("Original private prompt must stay hidden");
  await act(async () => button!.click());
  expect(openPrivateThread).toHaveBeenCalledExactlyOnceWith({ threadId: "private-thread", targetPartnerId: "bea",
    targetName: "Historical Bea" });
  renderedState = { ...renderedState, status: "offline" };
  await render(false);
  const offline = host.querySelector<HTMLButtonElement>('[aria-label="Received from Historical Bea"]');
  expect(offline?.disabled).toBe(true);
  await act(async () => offline!.click());
  expect(openPrivateThread).toHaveBeenCalledOnce(); expect(privateDirectory).toHaveBeenCalledOnce();
});

it("renders separate independent task outcomes from the original Partner's older timeline page", async () => {
  activePartner = { ...peer, partnerId: "ada", displayName: "Ada", canonicalSessionId: "session" };
  renderedState = { ...state, older: ["First retained result", "Second retained result"].map((result, index) => create(EventSchema, {
    eventId: `receipt-${index}`, identity: { sessionId: "session", generation: 1n }, cursor: { sequence: BigInt(index + 1) },
    payload: { kind: { case: "partnerSessionTaskReceipt", value: { taskId: "independent", title: "Independent inspection",
      execution: index + 1, status: PartnerSessionTaskStatus.COMPLETED, taskSessionId: "child", result } } }
  })) };
  await render(false);
  expect(host.textContent?.match(/Independent inspection/gu)).toHaveLength(2);
  expect(host.textContent).toContain("First retained result");
  expect(host.textContent).toContain("Second retained result");
  expect(host.textContent).toContain("Completed · #1");
  expect(host.textContent).toContain("Completed · #2");
  expect(host.querySelector('[aria-label="Open task"]')).toBeNull();
});

it("closes the native App view when a retained timeline card scrolls out and discards its late link grant", async () => {
  renderedState = { ...state, live: [create(EventSchema, { eventId: "mcp-app", identity: { sessionId: "session" }, cursor: { sequence: 1n },
    payload: { kind: { case: "mcpAppChanged", value: { card: { sessionId: "session", cardId: "app-card", title: "Retained App" } } } } })] };
  type Response = Awaited<ReturnType<MobileMcpAppApi["native"]>>;
  let returnLinks!: (result: Response) => void;
  let approveLateLink!: (result: Response) => void;
  let finishTeardown!: () => void;
  const links = new Promise<Response>(resolve => { returnLinks = resolve; });
  const lateGrant = new Promise<Response>(resolve => { approveLateLink = resolve; });
  const teardown = new Promise<void>(resolve => { finishTeardown = resolve; });
  const pendingPoll = new Promise<Response>(() => {});
  let nextPoll = links;
  const grant = create(McpAppNativeServiceOperateResponseSchema, { linkValidForMs: 15_000 });
  const native = vi.fn<MobileMcpAppApi["native"]>(async request => {
    if (request.operation === McpAppNativeOperation.OPEN) {
      return create(McpAppNativeServiceOperateResponseSchema, { document: { viewId: `view-${request.view?.openId}` } });
    }
    if (request.operation === McpAppNativeOperation.POLL) {
      const result = nextPoll;
      nextPoll = pendingPoll;
      return result;
    }
    if (request.operation === McpAppNativeOperation.AUTHORIZE_LINK) return request.linkId === "late" ? lateGrant : grant;
    return create(McpAppNativeServiceOperateResponseSchema);
  });
  const metadata = vi.fn<MobileMcpAppApi["metadata"]>(async request => {
    if (request.operation === McpAppOperation.TEARDOWN) await teardown;
    return create(McpAppServiceOperateResponseSchema);
  });
  openSystemLink.mockClear();
  let releaseNavigation!: () => void;
  const saving = new Promise<void>(resolve => { releaseNavigation = resolve; });
  const navigate = vi.fn<ComponentProps<typeof MobileMcpAppViewsProvider>["navigate"]>(async (_id, _url, target, authorized) => {
    if (target.kind === "groupMessage") await saving;
    return authorized();
  });
  await act(async () => root.render(createElement(MobileMcpAppViewsProvider, { ownerKey: "profile", navigate,
    bind: () => ({ ownerKey: "profile", native, metadata }), children: taskScreen() })));
  expect(host.textContent).toContain("Retained App");
  expect(native).not.toHaveBeenCalled();
  const item = timelineList!.data[0];
  const markVisible = (visible: boolean) => act(async () => timelineList!.onViewableItemsChanged({ viewableItems: visible ? [{ item, isViewable: true }] : [] }));
  await markVisible(true);
  const firstSlot = host.querySelector("[data-app-slot]")?.getAttribute("data-app-slot");
  expect(firstSlot).toBeTruthy();
  const url = "https://example.test/approved";
  const task = "joko://task/other?server=node&message=answer&event=sent";
  const group = "joko://partner-group/network%3Ajoin%3Aroom?server=node&message=reply&sequence=301&thread=thread";
  await act(async () => {
    receiveAppMessage!({ nativeEvent: { data: JSON.stringify({ key: appBridgeKey, message: { jsonrpc: "2.0", method: "ui/notifications/initialized" } }) } });
    returnLinks(create(McpAppNativeServiceOperateResponseSchema, { eventsJson: JSON.stringify([
      { seq: 1, openLink: { id: "visible", url } }, { seq: 2, openLink: { id: "task", url: task } },
      { seq: 3, openLink: { id: "saving", url: group } }, { seq: 4, openLink: { id: "late", url: task } }
    ]) }));
  });
  expect(openSystemLink).toHaveBeenCalledExactlyOnceWith(url);
  expect(navigate).toHaveBeenNthCalledWith(1, "session", task, {
    kind: "session", sessionId: "other", serverId: "node", messageId: "answer", messageEventId: "sent"
  }, expect.any(Function));
  expect(navigate).toHaveBeenNthCalledWith(2, "session", group, expect.objectContaining({ kind: "groupMessage" }), expect.any(Function));
  expect(native).toHaveBeenCalledWith(expect.objectContaining({ operation: McpAppNativeOperation.LINK_RESULT, linkId: "task", success: true }));
  expect(native).not.toHaveBeenCalledWith(expect.objectContaining({ operation: McpAppNativeOperation.LINK_RESULT, linkId: "saving" }));
  expect(native).toHaveBeenCalledWith(expect.objectContaining({ operation: McpAppNativeOperation.AUTHORIZE_LINK, linkId: "late", url: task }));
  await markVisible(false);
  expect(host.textContent).toContain("Retained App");
  expect(host.querySelector("[data-app-slot]")).toBeNull();
  expect(host.querySelector("[data-app-host]")).not.toBeNull();
  expect(metadata).toHaveBeenCalledWith(expect.objectContaining({ operation: McpAppOperation.TEARDOWN }));
  await act(async () => { releaseNavigation(); approveLateLink(grant); });
  expect(openSystemLink).toHaveBeenCalledOnce();
  expect(navigate).toHaveBeenCalledTimes(2);
  expect(native).toHaveBeenCalledWith(expect.objectContaining({ operation: McpAppNativeOperation.LINK_RESULT, linkId: "saving", success: false }));
  expect(native).toHaveBeenCalledWith(expect.objectContaining({ operation: McpAppNativeOperation.LINK_RESULT, linkId: "late", success: false }));
  await act(async () => finishTeardown());
  await markVisible(true);
  const nextSlot = host.querySelector("[data-app-slot]")?.getAttribute("data-app-slot");
  expect(nextSlot).toBeTruthy();
  expect(nextSlot).not.toBe(firstSlot);
});

it("requires destructive Alert confirmation before removing a pending outbox message even if the record updates while open", async () => {
  sendFollowSourceKey = "owned-task";
  const queued: MobileTaskOutboxRecord = {
    id: "pending-remove",
    operationId: "pending-remove-op",
    owner: { profileId: "profile", origin: "https://owned.invalid", serverId: "server", connectionId: "connection", deviceId: "device" },
    sessionId: "session",
    backendId: "backend",
    targetId: "target",
    runtimeGeneration: "7",
    createdAt: 1000,
    deliveryMode: QueueDeliveryMode.PROMPT,
    permissionMode: PermissionMode.ASK,
    planMode: false,
    input: plainTextMobileComposerDraft("Remove me safely"),
    storageIds: [],
    state: "queued",
    attempted: false
  };
  retainedOutbox = [queued];
  await act(async () => root.render(taskScreen()));
  const removeButtons = Array.from(host.querySelectorAll("button"))
    .filter(item => item.getAttribute("aria-label") === mobileMessage("en", "common.remove"));
  expect(removeButtons.length).toBeGreaterThan(0);

  await act(async () => removeButtons[0]!.click());
  expect(cancelOutbox).not.toHaveBeenCalled();
  expect(showAlert).toHaveBeenCalledOnce();
  const [title, , buttons] = showAlert.mock.calls[0]!;
  expect(title).toBe(mobileMessage("en", "task.outboxRemoveTitle"));
  const destructive = buttons?.find(button => button.style === "destructive");
  expect(destructive?.text).toBe(mobileMessage("en", "common.remove"));

  for (const replacement of [
    { ...queued, operationId: "another-attempt" },
    { ...queued, createdAt: queued.createdAt + 1 },
    { ...queued, owner: { ...queued.owner, connectionId: "another-connection" } },
    { ...queued, state: "confirming" as const, attempted: true },
    { ...queued, state: "accepted" as const, attempted: true }
  ]) {
    retainedOutbox = [replacement];
    await act(async () => destructive?.onPress?.());
    expect(cancelOutbox).not.toHaveBeenCalled();
  }
  // Preparation can replace the record object without replacing the original attempt.
  retainedOutbox = [{ ...queued, state: "failed", failureKind: "preparation", error: "Network offline" }];
  await act(async () => destructive?.onPress?.());
  expect(cancelOutbox).toHaveBeenCalledExactlyOnceWith(queued);
});

it("renders the associated PR strip above the task composer and opens the PR webUrl on tap", async () => {
  sendFollowSourceKey = "owned-task";
  const withPr = create(SessionSchema, {
    ...session,
    codeHostPullRequests: [create(CodeHostPullRequestProjectionSchema, {
      reference: {
        referenceKey: "github.com/joko/mobile#42",
        host: "github.com",
        repositoryOwner: "joko",
        repositoryName: "mobile",
        number: 42n,
        webUrl: "https://github.com/joko/mobile/pull/42"
      },
      observed: true,
      title: "Mobile client updates"
    })]
  });
  const prSnapshot = create(SnapshotSchema, { sessions: [withPr] });
  renderedState = { ...state, owner: prSnapshot, detail: prSnapshot };
  openSystemLink.mockClear();
  await act(async () => root.render(taskScreen()));
  expect(host.textContent).toContain("#42");
  expect(host.textContent).toContain("Mobile client updates");
  const prChip = Array.from(host.querySelectorAll("button"))
    .find(item => item.getAttribute("aria-label")?.includes("#42"));
  expect(prChip).toBeDefined();
  await act(async () => prChip!.click());
  expect(openSystemLink).toHaveBeenCalledExactlyOnceWith("https://github.com/joko/mobile/pull/42");
});

it("renders dedicated partial-index zero-match clarity in FilesScreen instead of contradictory No matching files", async () => {
  filesToolbar = undefined;
  renderedState = {
    ...state,
    files: {
      ...emptyMobileFilesState(),
      open: true,
      status: "ready",
      authorityKey: "files-owner",
      fileIndex: ["src/a.ts", "src/b.ts"],
      fileIndexTruncated: true,
      searchQuery: "unindexed.ts",
      searchMode: "name",
      searchStatus: "ready",
      searchResults: [],
      searchTruncated: true,
      searchTotalFiles: 0
    }
  };
  await act(async () => root.render(createElement(FilesScreen, { colors, state: renderedState, locale: "en", onBack() {}, onAdded() {} })));
  expect(filesToolbar).toBeDefined();
  await act(async () => filesToolbar!.onQueryChange("unindexed.ts"));
  expect(host.textContent).toContain(mobileMessage("en", "files.noMatchesPartialIndex", { count: 2 }));
  expect(host.textContent).not.toContain(mobileMessage("en", "files.noMatches"));
});
