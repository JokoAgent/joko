// @vitest-environment jsdom
import { act, createElement, forwardRef, useContext, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import { ExtraDirectoryAccess, GetPartnerNetworkResponseSchema, ListProjectDirectoriesResponseSchema, projectSymbols } from "@joko/contracts";
import { GetProjectCreationReviewResponseSchema, ProjectClonePhase, ProjectCreationDraftSchema, ProjectImportFailure,
  ProjectImportJobSchema, ProjectImportState } from "@joko/contracts";
import type { MobileProjectApi, MobileProjectCreationApi } from "./mobile-projects";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { PartnerNetworkRoomSchema, SessionInboxCompletionSchema, SessionSchema, SessionState, SessionSnoozeSchema, SessionPairedWorkerOriginSchema, SnapshotSchema, SnapshotScopeSchema, OwnerSnapshotScopeSchema, SessionSnapshotScopeSchema,
  ServerInfoSchema, RevisionSchema, EventCursorSchema, EventSchema, MessageRole, PartnerLearningKind, PartnerLearningAction,
  SessionAttentionKind, SessionAttentionSchema, SessionTitleSuggestionStatus, SuggestSessionTitleResponseSchema, TaskTagColor, TaskTagSchema,
  ScheduleRunOutcome, ScheduleSchema, ScheduleState, SessionAutomationOriginSchema,
  TargetState, ConnectionSchema, ConnectionState, DeviceSchema, DeviceKind, CapabilitySupport, CapabilitySchema, CapabilityManifestSchema, BackendDescriptorSchema, NativeSessionBindingSchema,
  PermissionMode, TargetSchema, ToolCallState, WorkspaceDescriptorSchema, WorkspaceKind, capabilityNames } from "@joko/contracts";
import { profilePartner } from "./test/mobile-partner-profile";
import { ControlDesktopVoiceConversationResponseSchema, DesktopVoiceConversationAction as VoiceAction } from "@joko/contracts";
import type { MobilePartnerVoiceTransport } from "./mobile-partner-voice";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { MobileClient, MobileState } from "./mobile-client";
import type { MobileHomeViewState } from "./mobile-task-home-navigation";
import { DEFAULT_MOBILE_HOME_DISPLAY } from "./home-navigation";
import { mobileMessage } from "./mobile-messages";
import { buildMobileMessageDeepLink, projectMobileHomeSearchMessageFocus } from "./mobile-native-intent";
import { useMobileHomeViewPreference } from "./mobile-home-view-preference";
import { MobileComposerDraftStore } from "./composer-draft-store";
import { MobileNewTaskDraftStore } from "./new-task-draft-store";
import { plainTextMobileComposerDraft } from "./mobile-composer-document";
import { settleMobileHoldToTalk } from "./mobile-hold-to-talk";
import type { MobileComposerRichInput } from "./MobileComposerRichInput";
import type { MobileDrawerProps } from "./MobileDrawer";
import type { MobileTaskHeader } from "./MobileTaskHeader";
import type { MobileWindowGeometry } from "./mobile-window-geometry";
import type { MobileThemePreferenceState } from "./mobile-theme-preference";
import type { UseMobileVoiceInputOptions } from "./use-mobile-voice-input";
import type { MobileIncomingShareInbox, MobileIncomingShareReadyBatch, MobileIncomingShareSnapshot } from "./mobile-incoming-share";

type NativeProps = {
  children?: ReactNode;
  accessibilityLabel?: string;
  accessibilityRole?: string;
  testID?: string;
  style?: unknown;
  pointerEvents?: string;
  accessibilityElementsHidden?: boolean;
  accessibilityLiveRegion?: "none" | "polite" | "assertive";
  consumedBottomInset?: number;
  mockPanResponder?: number;
};
const surface = ({ children, accessibilityLabel, testID, style, pointerEvents, accessibilityElementsHidden, accessibilityLiveRegion, consumedBottomInset, mockPanResponder }: NativeProps) => createElement("div", {
  "aria-label": accessibilityLabel, "data-testid": testID, "data-native-style": JSON.stringify(style),
  "data-pointer-events": pointerEvents, "aria-hidden": accessibilityElementsHidden, "aria-live": accessibilityLiveRegion, "data-consumed-bottom-inset": consumedBottomInset,
  "data-pan-responder": mockPanResponder
}, children);
const empty = Object.freeze([]);
const homeConnectionId = "home-connection";
const select = vi.fn<MobileClient["select"]>(async () => {});
const connectSaved = vi.fn<MobileClient["connectSaved"]>(async () => {});
const around = vi.fn<MobileClient["around"]>(async () => {});
const latest = vi.fn();
const taskReadingPosition = vi.fn<MobileClient["taskReadingPosition"]>();
const restoreTaskReadingPosition = vi.fn<MobileClient["restoreTaskReadingPosition"]>();
let linkListener: ((event: { readonly url: string }) => void) | undefined;
const searchHome = vi.fn(async () => {});
const scrollToIndex = vi.fn();
const scrollHomeTo = vi.fn();
type NativeMeasure = (x: number, y: number, width: number, height: number) => void;
const homeHeaderBounds = new Map<string, { readonly top: number; readonly height: number }>();
type NativePanFixture = Record<string, (_event?: unknown, gesture?: { y0?: number; moveY?: number; dy?: number }) => unknown>;
const panResponders: NativePanFixture[] = [];
type HomeListProps = {
  sections: readonly { key: string; data: readonly unknown[] }[];
  renderItem: (value: { item: unknown; index: number; section: HomeListProps["sections"][number] }) => ReactNode;
  renderSectionHeader: (value: { section: unknown }) => ReactNode;
  renderSectionFooter?: (value: { section: unknown }) => ReactNode;
  ListEmptyComponent?: ReactNode;
  onLayout: (event: { nativeEvent: { layout: { height: number } } }) => void;
  onContentSizeChange: (width: number, height: number) => void;
  onScroll: (event: { nativeEvent: { contentOffset: { y: number } } }) => void;
  scrollEnabled?: boolean;
};
let homeListProps: HomeListProps;
let showTaskTimelineRows: (() => void) | undefined;
const setSessionPinned = vi.fn<MobileClient["setSessionPinned"]>(async () => true);
const playTaskFeedback = vi.fn(async (_kind: string) => true);
const markSessionUnread = vi.fn<MobileClient["markSessionUnread"]>(async () => true);
const acknowledgeSessionAttention = vi.fn<MobileClient["acknowledgeSessionAttention"]>(async () => true);
const markInboxRead = vi.fn<MobileClient["markInboxRead"]>(async () => true);
const completeRetainedInboxTask = vi.fn<MobileClient["completeRetainedInboxTask"]>(async () => true);
const setSessionSnooze = vi.fn<MobileClient["setSessionSnooze"]>(async () => true);
const canQueueOfflineInbox = vi.fn(() => false);
const queueOfflineInbox = vi.fn<MobileClient["queueOfflineInbox"]>(async () => true);
const setSessionArchived = vi.fn(async (_sessionId: string, _archived: boolean, _archiveConfirmation?: string) => true);
const archiveConfirmation = "a".repeat(64);
const prepareSessionArchive = vi.fn<MobileClient["prepareSessionArchive"]>(async sessionId => ({
  preview: { hasWorktree: false, gitOperation: false, dirty: false, activeBoundScheduleCount: 0, activeBoundScheduleNames: [], archiveConfirmation },
  archive: async onConfirmed => {
    const accepted = await setSessionArchived(sessionId, true, archiveConfirmation);
    if (accepted) onConfirmed?.();
    return accepted;
  }
}));
const renameSession = vi.fn(async () => true);
const deleteSession = vi.fn(async () => true);
const suggestTaskTitle = vi.fn(async (_key: string, _signal: AbortSignal) => create(SuggestSessionTitleResponseSchema, {
  title: "Suggested title", status: SessionTitleSuggestionStatus.OK
}));
const alert = vi.fn();
const setNativeColorScheme = vi.fn();
const themeListeners = new Set<() => void>();
let themeSnapshot: MobileThemePreferenceState = { preference: "system", status: "ready", saving: false };
const reconcile = vi.fn(async () => {});
const dismissUnconfirmed = vi.fn(async (_operationId: string) => {});
const refresh = vi.fn(async () => {});
const writeClipboard = vi.fn(async () => true);
const draftValues = new Map<string, string>();
const drafts = new MobileComposerDraftStore({ getItem: async key => draftValues.get(key) ?? null,
  setItem: async (key, value) => { draftValues.set(key, value); }, removeItem: async key => { draftValues.delete(key); } });
let mountedDrafts = drafts;
const sendTask = vi.fn<MobileClient["send"]>();
const originalDraftFlush = drafts.flush.bind(drafts);
const draftFlush = vi.spyOn(drafts, "flush");
const newTaskDraftValues = new Map<string, string>();
const newTaskDrafts = new MobileNewTaskDraftStore({ getItem: async key => newTaskDraftValues.get(key) ?? null,
  setItem: async (key, value) => { newTaskDraftValues.set(key, value); }, removeItem: async key => { newTaskDraftValues.delete(key); } });
const newTaskFlush = vi.spyOn(newTaskDrafts, "flush");
const createNewTask = vi.fn<MobileClient["create"]>(async () => ({ created: false, sent: false, definitive: true }));
const canQueueOfflineNewTask = vi.fn<MobileClient["canQueueOfflineNewTask"]>(() => false);
const openNewComposerDraft = vi.fn<MobileClient["openNewComposerDraft"]>();
const openPairedDraft = vi.fn<MobileClient["openPairedDraft"]>();
const replayPairedNewTaskDraft = vi.fn<MobileClient["replayPairedNewTaskDraft"]>(async () => false);
const watchPairedDraftPresence = vi.fn<MobileClient["watchPairedDraftPresence"]>();
const removePairedFile = vi.fn(async () => {});
const newTaskNativeSessionBrowser = vi.fn<MobileClient["newTaskNativeSessionBrowser"]>();
const projectNewTaskWorker = vi.fn<MobileClient["newTaskCollaborationDraft"]>();
const taskModelGroupTransport = vi.fn<MobileClient["taskModelGroupTransport"]>();
const onBack = vi.fn(), onSearchFocus = vi.fn(), onNavigated = vi.fn();
const blurTaskComposer = vi.fn(), dismissKeyboard = vi.fn();
let dimensions = { width: 390, height: 844, scale: 1, fontScale: 1 };
let safeAreaBottom = 0;
let platformOS = "android";
let platformVersion: string | number = 35;
let taskWindowGeometry: MobileWindowGeometry | undefined;
let observedHeaderRole: "ordinary" | "worker" = "ordinary";
let pendingHeaderRole: Promise<"ordinary" | "worker"> | undefined;
let voiceOptions: UseMobileVoiceInputOptions;
let incomingShareSnapshot: MobileIncomingShareSnapshot = { supported: false, busy: false };
const nativePresses = new WeakMap<HTMLButtonElement, () => void>();
const bindIncomingShare = vi.fn<MobileIncomingShareInbox["bind"]>();
const claimIncomingShare = vi.fn<MobileIncomingShareInbox["claim"]>();
const removeIncomingItem = vi.fn<MobileIncomingShareInbox["removeItem"]>();
const discardIncomingBatch = vi.fn<MobileIncomingShareInbox["discard"]>();
let headerSourceEpoch = 0;
let shareSelectionActive = false;
let composerProps: ComponentProps<typeof MobileComposerRichInput>;
let headerProps: ComponentProps<typeof MobileTaskHeader>;
let drawerProps: MobileDrawerProps;
let finishDrawerClose: (() => void) | undefined;
let taskNavigationPort: import("./App").TaskHomeNavigationPort | undefined;
let TaskScreen: typeof import("./App").TaskScreen;
let App: typeof import("./App").App;
let ConversationLinks: typeof import("./MobileConversationLinks").MobileConversationLinks;
type AppLinkProps = ComponentProps<typeof import("./MobileMcpAppViews").MobileMcpAppViewsProvider>;
let navigateAppLink: AppLinkProps["navigate"];
let messageActionsProps: ComponentProps<typeof import("./MobileActionSheet").MobileActionSheet> | undefined;
type TaskProps = ComponentProps<typeof import("./App").TaskScreen>;
let taskProps: TaskProps;

function DrawerFixture(props: MobileDrawerProps): ReactNode {
  drawerProps = props;
  const [mounted, setMounted] = useState(false);
  const wasMounted = useRef(false);
  const latest = useRef(props); latest.current = props;
  finishDrawerClose = () => setMounted(false);
  useEffect(() => {
    if (props.visible && !mounted) { setMounted(true); latest.current.onMountedChange?.(true); }
  }, [props.visible, mounted]);
  useEffect(() => {
    const previous = wasMounted.current; wasMounted.current = mounted;
    if (previous && !mounted) { latest.current.onMountedChange?.(false); latest.current.onClosed?.(); }
  }, [mounted]);
  return mounted ? createElement("div", { "data-testid": "drawer-fixture" }, props.children) : null;
}
let state: MobileState;
let cachedConnectingTaskId: string | undefined;
let learningPartner: typeof profilePartner | undefined;
const richAnswerText = '```joko-ui\n' + JSON.stringify({ seq: 1, op: "create", id: "go", kind: "button", props: { label: "Continue", send: "Continue this task" } }) + '\n```';
let richAnswerBinding: ComponentProps<typeof import("./MobileMarkdownMessage").MobileMarkdownMessage>["onSendRichAnswer"];
const sendRichAnswer = vi.fn<MobileClient["sendRichAnswer"]>(async () => true);
let partnerVoicePort: MobilePartnerVoiceTransport | undefined;
const partnerCallAudio = { permission: vi.fn(async () => true), start: vi.fn(async () => {}), stop: vi.fn(async () => {}),
  mute: vi.fn(async () => {}), interrupt: vi.fn(async () => undefined), play: vi.fn(async () => "queued" as const), background: vi.fn(async () => {}) };
let collaborationApi: import("./mobile-collaboration").MobileCollaborationApi | undefined;
let learningProfileProps: ComponentProps<typeof import("./MobilePartnerProfileSheet").MobilePartnerProfileSheet> | undefined;
const projectApi = vi.fn<MobileClient["projectApi"]>();
const projectCreationApi = vi.fn<MobileClient["projectCreationApi"]>();
const partnerNetworkPresentationKey = vi.fn<MobileClient["partnerNetworkPresentationKey"]>();
const projectPresentationKey = vi.fn<MobileClient["projectPresentationKey"]>();
const projectPhoto = vi.fn<typeof import("./mobile-partner-avatar").pickMobilePartnerPhoto>();
const client = new Proxy({
  projectApi, projectPresentationKey, projectCreationApi, partnerNetworkPresentationKey,
  get state() { return state; }, select, connectSaved, around, latest, taskReadingPosition, restoreTaskReadingPosition, sendRichAnswer, send: sendTask,
  searchHome, setSessionPinned, setSessionArchived, prepareSessionArchive, renameSession, deleteSession, suggestTaskTitle, reconcile, dismissUnconfirmed, refresh,
  partnerRosterSources: () => empty, partnerNetworkApi: vi.fn<() => import("./mobile-partner-network").MobilePartnerNetworkApi | undefined>(),
  completeRetainedInboxTask, setSessionSnooze, canQueueOfflineInbox, queueOfflineInbox, offlineInboxProjection: () => state.owner,
  canOpenCachedTaskWhileConnecting: (sessionId: string) => sessionId === cachedConnectingTaskId,
  taskQueueItems: () => empty, taskRetryableQueueItems: () => empty, taskInteractions: () => empty, taskTimelineRows: () => empty,
  subscribe: () => () => {}, taskForeground: () => true, taskQueueCapabilities: () => ({}), taskPendingImagePasteCount: () => 0,
  partnerConversationTransport: () => learningPartner ? { ownerKey: "original-partner-owner" } : undefined,
  partnerVoiceTransport: () => partnerVoicePort,
  carPlayVoiceTransport: async () => partnerVoicePort,
  partnerProfileTransport: () => learningPartner ? { ownerKey: "original-partner-owner" } : undefined,
  taskDraftProfileId: () => state.activeProfileId,
  sessionAttentionOwnerKey: () => state.status === "connected" ? `${state.activeProfileId}/${state.owner?.generation}` : undefined,
  inboxReadSourceKey: () => `${state.activeProfileId}/${state.owner?.generation}/${state.status}`, markInboxRead,
  markSessionUnread,
  acknowledgeSessionAttention,
  taskHeaderSourceKey: () => state.status === "connected" && state.selectedId ? `${state.activeProfileId}/${state.selectedId}/${headerSourceEpoch}` : undefined,
  readTaskHeaderRole: async () => pendingHeaderRole ?? observedHeaderRole,
  taskCollaborationApi: () => collaborationApi,
  newTaskCollaborationDraft: projectNewTaskWorker,
  newComposerOwnerKey: () => openNewComposerDraft.getMockImplementation() && "node/form",
  openNewComposerDraft, openPairedDraft, replayPairedNewTaskDraft,
  pairedDraftPresenceOwnerKey: () => watchPairedDraftPresence.getMockImplementation() && state.status === "connected" ? `presence/${state.activeProfileId}` : undefined,
  watchPairedDraftPresence,
  newTaskNativeSessionBrowser,
  newTaskModels: () => empty,
  newTaskModelFavoriteOwner: (targetId: string) => state.status === "connected" ? "node/" + targetId : undefined,
  taskModelGroupTransport,
  refreshNewTaskGroupMedia: async () => {},
  restoreNewTaskModel: async (targetId: string) => targetId,
  newTaskWorktreeMode: (targetId: string) => ({ ownerKey: targetId,
    read: (_signal: AbortSignal, proof?: { repositoryRoot?: string }) => readWorktreeMode(targetId, proof?.repositoryRoot),
    save: (mode: string, proof?: { repositoryRoot?: string }) => saveWorktreeMode(targetId, mode, proof?.repositoryRoot) }),
  newTaskWorktreeOwnerKey: (targetId: string) => `worktree-${targetId}`,
  loadNewTaskWorktree: async (targetId: string): Promise<import("./mobile-automation-authoring").MobileAutomationWorktreeProof> => ({ targetId, eligibility: "eligible", canRefreshRemote: true, repositoryRoot: "/project",
    sources: [{ ref: "refs/heads/review", displayName: "review", commit: "a".repeat(40), remote: false, current: false }] }),
  create: createNewTask, canQueueOfflineNewTask
}, { get: (object, key) => key in object ? object[key as keyof typeof object] : () => undefined });
const readWorktreeMode = vi.fn(async (_id: string, _repository?: string): Promise<string | undefined> => undefined);
const saveWorktreeMode = vi.fn(async (_id: string, _mode: string, _repository?: string) => {});
let SessionsScreen: typeof import("./App").SessionsScreen;
let NewTaskScreen: typeof import("./App").NewTaskScreen;
type ScreenProps = ComponentProps<typeof import("./App").SessionsScreen>;
let host: HTMLDivElement;
let root: Root;
let viewState: MobileHomeViewState;
let props: ScreenProps;
const colors = { background: "#fff", surface: "#fff", ink: "#111", muted: "#666", border: "#ccc",
  accent: "#f80", negative: "#c00", brandBackground: "#ffe", dark: false };
const onNew = vi.fn(), onSelect = vi.fn(), onMenu = vi.fn(), onOpenShare = vi.fn(), runNavigation = vi.fn();
const message = (key: Parameters<typeof mobileMessage>[1]) => mobileMessage("en", key);
const subscribe = () => () => {};
const hydrate = async () => {};

beforeAll(async () => {
  vi.stubGlobal("__DEV__", false);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const registerHeadlessTask = vi.fn();
  vi.doMock("react-native", () => ({
    AppRegistry: { registerHeadlessTask },
    View: forwardRef((props: NativeProps, ref) => {
      useImperativeHandle(ref, () => props.testID?.startsWith("home-project-heading:") ? {
        measureInWindow: (callback: NativeMeasure) => {
          const bounds = homeHeaderBounds.get(props.testID!);
          callback(0, bounds?.top ?? 0, 320, bounds?.height ?? 0);
        }
      } : null, [props.testID]);
      return surface(props);
    }), Text: surface, ScrollView: surface, Image: surface, ActivityIndicator: surface,
    SectionList: forwardRef((listProps: HomeListProps, ref) => {
      homeListProps = listProps;
      const { sections, renderItem, renderSectionHeader, renderSectionFooter, ListEmptyComponent } = listProps;
      useImperativeHandle(ref, () => ({ getScrollResponder: () => ({ scrollTo: scrollHomeTo,
        getNativeScrollRef: () => ({ measureInWindow: (callback: NativeMeasure) => callback(0, 100, 320, 240) })
      }) }), []);
      return createElement("div", { "data-testid": "home-list" }, sections.length === 0 ? ListEmptyComponent
        : sections.map(section => createElement("section", { key: section.key }, renderSectionHeader({ section }),
          section.data.map((item, index) => createElement("div", { key: index }, renderItem({ item, index, section }))), renderSectionFooter?.({ section }))));
    }),
    FlatList: forwardRef(({ data, renderItem, ListEmptyComponent, onViewableItemsChanged }: { data?: readonly { id: string }[];
      renderItem?: (value: { item: unknown }) => ReactNode; ListEmptyComponent?: ReactNode;
      onViewableItemsChanged?: (event: { viewableItems: readonly { item: unknown; isViewable: boolean }[] }) => void }, ref) => {
      useImperativeHandle(ref, () => ({ scrollToIndex, scrollToEnd() {}, scrollToOffset() {} }), []);
      if (onViewableItemsChanged) {
        showTaskTimelineRows = () => onViewableItemsChanged({ viewableItems: (data ?? []).map(item => ({ item, isViewable: true })) });
      }
      return createElement("div", {}, data?.length && renderItem
        ? data.map(item => createElement("div", { key: item.id }, renderItem({ item }))) : ListEmptyComponent);
    }),
    TextInput: forwardRef<HTMLInputElement, { value?: string; defaultValue?: string; accessibilityLabel?: string; placeholder?: string;
      onChangeText?: (value: string) => void; onFocus?: () => void; onBlur?: () => void }>((input, ref) => {
      const field = useRef<HTMLInputElement>(null);
      useImperativeHandle(ref, () => Object.assign(field.current!, { clear() { field.current!.value = ""; } }), []);
      useLayoutEffect(() => { if (input.value !== undefined) field.current!.value = input.value; });
      return createElement("input", { ref: field, defaultValue: input.defaultValue ?? input.value ?? "",
        "aria-label": input.accessibilityLabel, placeholder: input.placeholder, readOnly: !input.onChangeText,
        onFocus: input.onFocus, onBlur: input.onBlur, onInput: event => input.onChangeText?.(event.currentTarget.value) });
    }),
    Modal: ({ visible, children }: { visible?: boolean; children?: ReactNode }) => visible
      ? createElement("div", { "data-testid": "native-modal" }, children) : null,
    Pressable: ({ children, onPress, disabled, accessibilityLabel, accessibilityHint, accessibilityState, accessibilityRole, style }: {
      children?: ReactNode | ((value: { pressed: boolean }) => ReactNode); onPress?: () => void; disabled?: boolean;
      accessibilityLabel?: string; accessibilityHint?: string; style?: unknown;
      accessibilityState?: { selected?: boolean; disabled?: boolean; checked?: boolean | "mixed"; expanded?: boolean }; accessibilityRole?: string;
    }) => createElement("button", { onClick: onPress, disabled, "aria-label": accessibilityLabel,
      ref: (button: HTMLButtonElement | null) => { if (button && onPress && !disabled) nativePresses.set(button, onPress); },
      "aria-description": accessibilityHint, "data-native-style": JSON.stringify(style),
      role: accessibilityRole === "tab" || accessibilityRole === "checkbox" ? accessibilityRole : undefined,
      "aria-selected": accessibilityState?.selected, "aria-checked": accessibilityState?.checked, "aria-expanded": accessibilityState?.expanded },
      typeof children === "function" ? children({ pressed: false }) : children),
    StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1, absoluteFill: {} },
    Platform: { get OS() { return platformOS; }, get Version() { return platformVersion; },
      select: (value: Record<string, unknown>) => value[platformOS] ?? value.default },
    AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
    BackHandler: { addEventListener: () => ({ remove() {} }) }, Keyboard: { dismiss: dismissKeyboard, addListener: () => ({ remove() {} }) },
    PanResponder: { create: (handlers: NativePanFixture) => ({ panHandlers: { mockPanResponder: panResponders.push(handlers) - 1 } }) },
    AccessibilityInfo: { announceForAccessibility() {}, setAccessibilityFocus() {}, addEventListener: () => ({ remove() {} }) },
    Linking: { getInitialURL: async () => null, addEventListener: (_event: string, listener: typeof linkListener) => {
      linkListener = listener;
      return { remove() { linkListener = undefined; } };
    } }, Alert: { alert }, Appearance: { setColorScheme: setNativeColorScheme }, findNodeHandle: () => null, useColorScheme: () => "light",
    useWindowDimensions: () => dimensions
  }));
  vi.doMock("react-native-safe-area-context", () => ({ SafeAreaProvider: surface, SafeAreaView: surface,
    useSafeAreaInsets: () => ({ top: 0, left: 0, bottom: safeAreaBottom, right: 0 }) }));
  vi.doMock("react-native-webview", () => ({ WebView: surface }));
  vi.doMock("./MobileAdaptiveWindow", () => ({ MobileAdaptiveWindowProvider: surface,
    useMobileAdaptiveWindow: () => taskWindowGeometry ?? { ...dimensions, insets: { top: 0, left: 0, bottom: 0, right: 0 },
      regularWidth: dimensions.width >= 600, regularHeight: dimensions.height >= 600,
      barEdge: "none", regions: [], reservedRegionsSupported: false } }));
  vi.doMock("lucide-react-native", () => Object.fromEntries([...projectSymbols, "GitFork"].map(name =>
    [name, ({ children, color }: { children?: ReactNode; color?: string }) => createElement("span",
      { "data-symbol": name, "data-icon-color": color }, children)])));
  vi.doMock("react-native-svg", () => ({
    Svg: surface, Defs: surface, LinearGradient: surface, Stop: surface, Line: surface, Polygon: surface, Polyline: surface, Ellipse: surface,
    default: ({ children }: NativeProps) => createElement("svg", null, children),
    Path: ({ d }: { d: string }) => createElement("path", { d }),
    Rect: () => createElement("rect"), Circle: () => createElement("circle"),
    SvgXml: () => null
  }));
  vi.doMock("expo-status-bar", () => ({ StatusBar: () => null }));
  vi.doMock("expo-constants", () => ({ default: {} }));
  vi.doMock("expo-crypto", () => ({ randomUUID: () => "ui-occurrence", getRandomBytes: (count: number) => new Uint8Array(count).fill(1) }));
  vi.doMock("expo-clipboard", () => ({ setStringAsync: writeClipboard }));
  vi.doMock("expo-camera", () => ({ CameraView: () => null, useCameraPermissions: () => [undefined, vi.fn()] }));
  for (const name of ["expo-image-picker", "expo-image-manipulator", "expo-image", "expo-sharing", "expo-file-system",
    "expo-media-library", "expo-audio", "expo-network", "expo-secure-store", "expo-notifications", "expo-application"])
    vi.doMock(name, () => new Proxy({}, { get: (_object, key) => key === "then" ? undefined : () => undefined }));
  vi.doMock("expo-modules-core", () => ({ requireNativeModule: () => ({}),
    requireOptionalNativeModule: (name: string) => name === "JokoHaptics" ? { play: playTaskFeedback } : name === "JokoHandheld" ? null : {},
    NativeModule: class {}, EventEmitter: class {} }));
  vi.doMock("expo", () => ({ requireOptionalNativeModule: () => null }));
  vi.doMock("./mobile-client", () => ({ MobileClient: class { constructor() { return client; } } }));
  vi.doMock("./storage", () => new Proxy({
    mobileLocalePreferences: { snapshot: { effectiveLocale: "en", status: "ready" }, subscribe, hydrate },
    mobileThemePreferences: { get snapshot() { return themeSnapshot; }, hydrate,
      subscribe(listener: () => void) { themeListeners.add(listener); return () => themeListeners.delete(listener); } },
    mobileVoicePreferences: { snapshot: {}, subscribe, hydrate },
    mobileDiagnostics: { snapshot: { enabled: false }, subscribe, hydrate, record() {}, flush: hydrate, maintainExportCache: hydrate },
    mobileUpdates: { snapshot: { startup: "ready" }, subscribe, start: hydrate },
    mobileInteractionDrafts: { flush: hydrate },
    mobilePlainStorage: { getItem: async () => null, setItem: hydrate, removeItem: hydrate },
    mobileAttachmentFiles: { readOwnedBytes: async () => ({ bytes: Uint8Array.of(65) }), remove: removePairedFile },
    mobileReplyQuotePreferences: { snapshot: { ready: true, visible: true, saving: false, failed: false }, subscribe: () => () => {}, hydrate: async () => {} },
    get mobileComposerDrafts() { return mountedDrafts; }, mobileNewTaskDrafts: newTaskDrafts }, {
    get: (object, key) => key in object ? object[key as keyof typeof object] : {}, has: () => true,
    getOwnPropertyDescriptor: () => ({ configurable: true, enumerable: true, value: {} })
  }));
  for (const name of ["network", "native-lan-discovery", "native-notifications", "mobile-media-preview", "mobile-pdf-preview",
    "mobile-model-preview", "mobile-files-thumbnail-cache"])
    vi.doMock(`./${name}`, () => new Proxy({}, { get: () => ({}), has: () => true,
      getOwnPropertyDescriptor: () => ({ configurable: true, enumerable: true, value: {} }) }));
  vi.doMock("./mobile-file-share", () => ({ mobileFileShare: { maintain: hydrate } }));
  const incomingShare = { get snapshot() { return incomingShareSnapshot; }, subscribe, refresh: hydrate,
    bind: bindIncomingShare, claim: claimIncomingShare, canRemoveItems: true, removeItem: removeIncomingItem, discard: discardIncomingBatch };
  const { mobilePartnerGroupDraftSessionId, mobilePartnerGroupIncomingShareControls, planMobileIncomingShare } =
    await vi.importActual<typeof import("./mobile-incoming-share")>("./mobile-incoming-share");
  vi.doMock("./mobile-incoming-share", () => new Proxy({ mobileIncomingShare: incomingShare,
    mobilePartnerGroupDraftSessionId, mobilePartnerGroupIncomingShareControls, planMobileIncomingShare }, {
    get: (object, key) => key in object ? object[key as keyof typeof object] : {}, has: () => true,
    getOwnPropertyDescriptor: () => ({ configurable: true, enumerable: true, value: {} }) }));
  vi.doMock("./mobile-push-controller", () => ({ MobilePushController: class {
    readonly snapshot = {};
    subscribe = subscribe;
    start = hydrate;
    stop() {}
    handleAppStateChange() {}
    setLocale() {}
  } }));
  vi.doMock("./mobile-voice-dictionary-readonly-controller", () => ({ MobileVoiceDictionaryReadOnlyController: class { setSources() {} } }));
  vi.doMock("./MobileLinkspanHost", () => ({ MobileLinkspanHost: () => null }));
  vi.doMock("./MobileMcpAppViews", async () => {
    const views = await vi.importActual<typeof import("./MobileMcpAppViews")>("./MobileMcpAppViews");
    return { ...views, MobileMcpAppViewsProvider: (props: AppLinkProps) => {
      navigateAppLink = props.navigate;
      return createElement(views.MobileMcpAppViewsProvider, props);
    } };
  });
  vi.doMock("./MobileAndroidUpdateSheet", () => ({ MobileAndroidUpdateSheet: () => null }));
  vi.doMock("./MobileNativeIntentNotice", () => ({ MobileNativeIntentNotice: ({ recovery }: { recovery: string }) =>
    createElement("div", { role: "alert" }, recovery) }));
  for (const name of ["MobileSharedConnectionScreen", "MobileFileTextPreview", "MobileFilesPreviewPager", "MobileTimelineImage",
    "MobilePhotoLibrarySheet", "MobileThinkingCard", "MobileWorkGroupCard",
    "MobileAudioMetadataCard", "MobileToolCallCard", "MobileDelegatedTaskCard",
    "MobileTaskDerivationSheet", "MobileMessageRewindSheet", "MobileSessionDerivationMarker",
    "MobileComposerAtomSheet", "MobileCommandHelpSheet", "MobileQuoteSelectionSheet", "MobileInteractionSheet",
    "MobileRuntimeControlsSheet", "MobileContextSheet", "MobileNativeTreeSheet", "MobileSessionMentionSheet",
    "MobileWorkspaceMentionSheet", "MobileCatalogMentionSheet", "MobileConversationShareBar",
    "MobileConversationShareRenderer", "MobileImageLightbox", "MobileMediaPlayer", "MobilePdfViewer", "MobileModelViewer",
    "MobileOfflineNotice", "MobileAutomationsScreen", "MobilePartnersScreen", "MobilePartnerDirectoryScreen",
    "MobilePartnerWorkingStatus", "MobilePartnerResourcesScreen",
    "MobileExtensionsScreen", "MobileFilesToolbar", "MobileFilesBrowser", "MobileSettingsScreen", "MobileRemoteDesktopScreen",
    "MobileUpdateSurface", "MobileRuntimeCommandPalette"])
    vi.doMock(`./${name}`, () => new Proxy({}, { get: (_object, key) => key === "then" ? undefined : () => null,
      has: () => true, getOwnPropertyDescriptor: () => ({ configurable: true, enumerable: true, value: () => null }) }));
  vi.doMock("./MobileMarkdownMessage", () => ({
    MobileMarkdownMessage: ({ text, onSendRichAnswer }: { readonly text: string; readonly onSendRichAnswer?: typeof richAnswerBinding }) => {
      if (text === richAnswerText) richAnswerBinding = onSendRichAnswer;
      const link = useContext(ConversationLinks)?.(text, text);
      if (link) return createElement("button", { onClick: link.open }, "Follow " + link.title);
      return createElement("span", null, text);
    }
  }));
  vi.doMock("./SwipeableSessionRow", () => ({ SwipeableSessionRow: surface }));
  vi.doMock("./MobileActionSheet", () => ({ MobileActionSheet: (props: NonNullable<typeof messageActionsProps>) => {
    if (props.items.some(item => item.id === "copy-text" || item.id === "add-to-composer")) messageActionsProps = props;
    return null;
  } }));
  vi.doMock("./MobilePartnerProfileSheet", () => ({ MobilePartnerProfileSheet: (props: NonNullable<typeof learningProfileProps>) => {
    learningProfileProps = props;
    return props.visible ? createElement("output", { "data-testid": "learning-settings" }, props.initialLearningDestination ?? "profile") : null;
  } }));
  vi.doMock("./MobileTaskTags", () => ({ MobileTaskTagDots: () => null, MobileTaskTagQuickChoices: () => null,
    MobileTaskTagsSheet: () => null, mobileTaskTagName: () => "", mobileTaskTagColor: () => "#111111" }));
  vi.doMock("./mobile-partner-avatar", async () => ({ ...await vi.importActual("./mobile-partner-avatar"), pickMobilePartnerPhoto: projectPhoto }));
  vi.doMock("./MobilePartnerAvatar", () => ({ MobilePartnerAvatar: () => null, MobilePartnerAvatarProvider: surface }));
  vi.doMock("./mobile-partner-audio", () => ({ createPartnerAudio: () => partnerCallAudio }));
  vi.doMock("./MobilePartnerConversationRow", () => ({ MobilePartnerConversationRow: surface }));
  vi.doMock("./MobileKeyboardAvoidingView", () => ({ MobileKeyboardAvoidingView: surface,
    useMobileKeyboardState: () => ({ shown: false, height: 0 }) }));
  vi.doMock("./MobileTaskHeader", () => ({ MobileTaskHeader: (props: ComponentProps<typeof MobileTaskHeader>) => {
    headerProps = props;
    return createElement("div", { "data-testid": "task-header" }, createElement("button", { onClick: props.onNavigate }, "Task back"),
      props.quickSwitch ? createElement("button", { onClick: props.quickSwitch.onOpen }, "Quick switch") : null);
  } }));
  vi.doMock("./MobileDrawer", () => ({ MobileDrawer: DrawerFixture, useReducedMotion: () => true }));
  vi.doMock("./MobileComposerRichInput", () => ({ MobileComposerRichInput: forwardRef((props: ComponentProps<typeof MobileComposerRichInput>, ref) => {
    composerProps = props;
    if (ref && typeof ref !== "function") ref.current = { focus() {}, blur: blurTaskComposer } as never;
    return createElement("div", { "data-testid": "task-composer" }, props.draft.text);
  }), MobileComposerAtomChips: () => null, MobileAttachmentTray: () => null }));
  vi.doMock("./use-mobile-voice-input", () => ({ useMobileVoiceInput: (options: UseMobileVoiceInputOptions) => {
    voiceOptions = options;
    return { busy: false, recording: false, preparing: false };
  } }));
  vi.doMock("./use-mobile-partner-read", () => ({ useMobilePartnerIdentity: () => ({ ready: true, retrySequence: 0, partner: learningPartner }),
    useMobilePartnerRead: () => ({ ready: true, partner: learningPartner, retry() {} }) }));
  vi.doMock("./use-mobile-audio-artwork", () => ({ useMobileAudioArtwork: () => new Map() }));
  vi.doMock("./mobile-delegated-reader", () => ({ useMobileDelegatedTasks: () => ({ entries: empty, loading: false }) }));
  vi.doMock("./use-mobile-hidden-history", () => ({ useMobileHiddenHistory: () => false }));
  vi.doMock("./use-mobile-conversation-share", () => ({ useMobileConversationShare: () => ({ active: shareSelectionActive, busy: false, allSelected: false, toggleAll() {},
    selectedIds: [], enterVisible() {}, rowTouchHandlers() {} }) }));
  vi.doMock("./use-mobile-screenshot-selection", () => ({ useMobileScreenshotSelection() {} }));
  ConversationLinks = (await import("./MobileConversationLinks")).MobileConversationLinks;
  ({ App, SessionsScreen, TaskScreen, NewTaskScreen } = await import("./App"));
  expect(registerHeadlessTask).toHaveBeenCalledExactlyOnceWith("JokoReadNotification", expect.any(Function));
});

beforeEach(async () => {
  messageActionsProps = undefined;
  collaborationApi = undefined;
  learningPartner = undefined; learningProfileProps = undefined;
  richAnswerBinding = undefined; sendRichAnswer.mockClear();
    partnerVoicePort = undefined;
  cachedConnectingTaskId = undefined;
  taskWindowGeometry = undefined;
  platformOS = "android";
  platformVersion = 35;
  safeAreaBottom = 0;
  themeSnapshot = { preference: "system", status: "ready", saving: false };
  setNativeColorScheme.mockClear();
  observedHeaderRole = "ordinary"; shareSelectionActive = false;
  pendingHeaderRole = undefined;
  incomingShareSnapshot = { supported: false, busy: false };
  headerSourceEpoch = 0;
  createNewTask.mockClear();
  replayPairedNewTaskDraft.mockClear();
  taskModelGroupTransport.mockReset();
  await newTaskDrafts.clear({ profileId: "profile" });
  vi.useFakeTimers();
  for (const spy of [select, playTaskFeedback, searchHome, scrollToIndex, scrollHomeTo, setSessionPinned, setSessionArchived, prepareSessionArchive, renameSession, deleteSession, suggestTaskTitle, alert, reconcile, dismissUnconfirmed, refresh,
    writeClipboard, onNew, onSelect, onMenu, onOpenShare, runNavigation, onBack, onSearchFocus, onNavigated, newTaskFlush, blurTaskComposer, dismissKeyboard]) spy.mockClear();
  dimensions = { width: 390, height: 844, scale: 1, fontScale: 1 }; taskNavigationPort = undefined; finishDrawerClose = undefined;
  draftFlush.mockReset().mockImplementation(originalDraftFlush);
  mountedDrafts = drafts;
  sendTask.mockReset();
  drafts.save({ profileId: "profile", sessionId: "current" }, plainTextMobileComposerDraft("Retained composer"));
  await drafts.flush({ profileId: "profile", sessionId: "current" }); draftFlush.mockClear();
  select.mockImplementation(async sessionId => { state = { ...state, selectedId: sessionId }; });
  connectSaved.mockReset().mockResolvedValue(undefined);
  around.mockReset();
  latest.mockClear();
  taskReadingPosition.mockReset();
  restoreTaskReadingPosition.mockReset();
  homeHeaderBounds.clear();
  markSessionUnread.mockClear();
  projectApi.mockReset();
  projectCreationApi.mockReset();
  partnerNetworkPresentationKey.mockReset();
  projectPresentationKey.mockReset();
  projectPhoto.mockReset();
  acknowledgeSessionAttention.mockClear();
  markInboxRead.mockClear();
  completeRetainedInboxTask.mockClear();
  setSessionSnooze.mockClear();
  canQueueOfflineInbox.mockReturnValue(false);
  queueOfflineInbox.mockClear();
  showTaskTimelineRows = undefined;
  panResponders.length = 0;
  const sessions = [
    create(SessionSchema, { sessionId: "current", targetId: "dialogue", backendId: "backend", displayName: "Alpha", pinned: true, state: SessionState.IDLE }),
    create(SessionSchema, { sessionId: "other", targetId: "project", projectId: "project", backendId: "backend", displayName: "Beta", state: SessionState.IDLE }),
    create(SessionSchema, { sessionId: "archived", targetId: "project", projectId: "project", backendId: "backend", displayName: "Past", archived: true, state: SessionState.IDLE })
  ];
  const owner = create(SnapshotSchema, { snapshotId: "owner", generation: 1n, revision: { value: 1n }, sessions,
    connections: [{ connectionId: homeConnectionId }],
    targets: [{ targetId: "dialogue", backendId: "backend", displayName: "Dialogue" },
      { targetId: "project", workspaceId: "project-workspace", backendId: "backend", displayName: "Project" }] });
  state = { status: "connected", activeProfileId: "profile", selectedId: "current", owner, detail: owner, saved: [], pending: [],
    older: [], live: [], busy: false, historyBusy: false, historyEnd: true, readReceipts: {},
    partnerPrivate: { open: false },
    homeSearchQuery: "", homeSearchFilter: "active", homeSearchMatches: [], homeSearchStatus: "idle" } as unknown as MobileState;
  viewState = { search: "", statusFilter: "active" };
  host = document.body.appendChild(document.createElement("div")); root = createRoot(host);
  props = { colors, state, locale: "en", onNew, onSelect, onMenu, onOpenShare, currentSessionId: "current",
    incomingShare: { supported: true, busy: false }, menuButtonRef: { current: null }, searchFocusRequest: 0,
    viewState, onViewStateChange: next => { viewState = next; props = { ...props, viewState }; root.render(createElement(SessionsScreen, props)); },
    runNavigation, host: "drawer", foreground: true };
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove(); vi.useRealTimers();
});
async function render(patch: Partial<ScreenProps> = {}): Promise<void> {
  props = { ...props, ...patch }; state = props.state;
  await act(async () => root.render(createElement(SessionsScreen, props)));
}
function button(label: string): HTMLButtonElement {
  const found = Array.from(host.querySelectorAll<HTMLButtonElement>("button"))
    .find(item => item.getAttribute("aria-label") === label || item.textContent === label);
  expect(found, `visible action: ${label}`).toBeDefined(); return found!;
}
async function press(label: string): Promise<void> { await act(async () => button(label).click()); }
async function type(label: string, value: string): Promise<void> {
  const input = host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`) ?? Array.from(host.querySelectorAll<HTMLInputElement>("input"))
    .find(item => item.placeholder === label);
  expect(input).toBeDefined();
  await act(async () => { input!.value = value; input!.dispatchEvent(new Event("input", { bubbles: true })); });
}
async function option(label: string): Promise<void> {
  await press(mobileMessage("en", "home.optionsFor", { name: "Alpha" }));
  await press(label);
  await act(async () => {
    vi.advanceTimersToNextFrame();
    vi.advanceTimersToNextFrame();
  });
}

async function renderProjectCreation(where: "home" | "new" = "home", pendingIds: string[] = []) {
  const backend = create(BackendDescriptorSchema, { backendId: "backend", displayName: "Pi", capabilities: { capabilities: [
    create(CapabilitySchema, { name: capabilityNames.inputText, support: CapabilitySupport.SUPPORTED }),
    create(CapabilitySchema, { name: capabilityNames.workspaceExtraDirs, support: CapabilitySupport.SUPPORTED })
  ] } });
  const owner = create(SnapshotSchema, { ...state.owner!, backends: [backend] });
  const submit = vi.fn<MobileProjectCreationApi["submit"]>().mockResolvedValue({ operationId: "create", receipt: { state: "pending" } });
  const review = vi.fn<MobileProjectCreationApi["review"]>(async draft => create(GetProjectCreationReviewResponseSchema, {
    serverPath: draft.serverPath || "/host/Field-2", requestedPath: draft.serverPath || "/host/Field",
    displayName: draft.displayName || "work", projectsRoot: "/host", reviewKey: "sha256:" + "1".repeat(64),
    existingDirectory: !!draft.serverPath, requestedPathIsDirectory: true, repositoryUrl: draft.repositoryUrl
  }));
  const list = vi.fn<MobileProjectCreationApi["list"]>().mockResolvedValue([]);
  const read = vi.fn<MobileProjectCreationApi["read"]>().mockResolvedValue({ state: "uncertain" });
  const cancel = vi.fn<MobileProjectCreationApi["cancel"]>();
  const dismiss = vi.fn<MobileProjectCreationApi["dismiss"]>().mockResolvedValue(undefined);
  const api: MobileProjectCreationApi = { ownerKey: "original", pendingIds, review, submit, read, list, cancel, dismiss,
    browse: async path => create(ListProjectDirectoriesResponseSchema, { path: path || "/host", parentPath: path ? "/host" : "/",
      directories: path ? [] : [{ name: "work", path: "/host/work" }] }) };
  projectCreationApi.mockReturnValue(api);
  partnerNetworkPresentationKey.mockReturnValue("original");
  state = { ...state, owner, detail: owner };
  if (where === "home") {
    await render({ state, host: "home" });
    await press(message("home.display"));
  } else {
    await act(async () => root.render(createElement(NewTaskScreen, { colors, state, locale: "en", onBack,
      onCreated: vi.fn(), onImportedExistingTask() {}, showIncomingShareEmpty: false })));
  }
  await press("New project or imports");
  return { review, submit, read, list, cancel, dismiss, api };
}

it("reviews a mobile project clone in Home, checks directory access and polls the original import through cancel and retry", async () => {
  const { review, submit, read, list, cancel, dismiss } = await renderProjectCreation();
  await press("Git repository");
  await type("Repository URL", "https://user:secret@example.org/org/public.git");
  expect(button("Review project").disabled).toBe(true);
  await type("Repository URL", "https://example.org/org/public.git");
  await type("Project name", " Field ");
  await press("Clone latest revision only");
  await press("Mute completion notifications");
  await press("Project icon");
  await press("Rocket");
  await press("Use icon");
  await press("Add directory");
  await press("work");
  await press("Choose this directory");
  await press("Read and write");
  await press("Review project");
  expect(review).toHaveBeenCalledOnce();
  const draft = review.mock.calls[0]![0];
  expect(draft).toMatchObject({ backendId: "backend", displayName: "Field", projectNotificationsMuted: true,
    repositoryUrl: "https://example.org/org/public.git", shallow: true, projectIcon: expect.stringContaining("Rocket"),
    directories: [{ serverPath: "/host/work", access: ExtraDirectoryAccess.READ_WRITE }] });
  expect(host.textContent).toContain("/host/Field-2");
  expect(host.textContent).toContain("/host/work");
  expect(button("Clone and create project").disabled).toBe(true);
  await press("Back");
  await press("Review project");
  await press("Allow the listed directory access");
  expect(submit).not.toHaveBeenCalled();
  const job = create(ProjectImportJobSchema, { operationId: "create", draft, serverPath: "/host/Field-2", state: ProjectImportState.CLONING,
    progress: { phase: ProjectClonePhase.RECEIVING, percent: 30, done: 3n, total: 10n, bytesPerSecond: 8192n } });
  list.mockResolvedValue([job]);
  await press("Clone and create project");
  expect(submit).toHaveBeenCalledOnce();
  expect(submit.mock.calls[0]).toMatchObject([draft, { serverPath: "/host/Field-2", reviewKey: "sha256:" + "1".repeat(64) }, expect.any(AbortSignal)]);
  expect(host.textContent).toContain("30% · 3 / 10 · 8.0 KiB/s");
  expect(read).not.toHaveBeenCalled();
  cancel.mockResolvedValue({ ...job, state: ProjectImportState.CANCELLING });
  list.mockResolvedValue([{ ...job, state: ProjectImportState.FAILED, failure: ProjectImportFailure.CANCELLED }]);
  read.mockResolvedValue({ state: "cancelled" });
  await press("Cancel import");
  expect(cancel.mock.calls[0]?.[0]).toBe("create");
  expect(read.mock.calls[0]?.[0]).toBe("create");
  await press("Review and retry");
  await press("Review project");
  expect(review.mock.calls.at(-1)?.[0]).toMatchObject({ ...draft, replaceImportOperationId: "create" });
  expect(button("Clone and create project").disabled).toBe(true);
  expect(submit).toHaveBeenCalledOnce();
  expect(dismiss).not.toHaveBeenCalled();
});

it("opens mobile project registration from New task and keeps an unknown operation on the original connection", async () => {
  const { submit, read, review } = await renderProjectCreation("new");
  await press("Existing folder");
  expect(button("Review project").disabled).toBe(true);
  await press("Browse"); await press("work"); await press("Choose this directory");
  await press("Review project");
  expect(review.mock.calls[0]?.[0]).toMatchObject({ serverPath: "/host/work", parentPath: "", repositoryUrl: "" });
  submit.mockResolvedValue({ operationId: "original", receipt: { state: "uncertain" } });
  await press("Create project");
  expect(host.textContent).toContain("Waiting for the original receipt");
  expect(read.mock.calls[0]?.[0]).toBe("original");
  read.mockResolvedValue({ state: "created", targetId: "project" });
  await press("Check status");
  expect(read.mock.calls.at(-1)?.[0]).toBe("original");
  expect(submit).toHaveBeenCalledOnce();
  await press("Done");
  expect(host.textContent).not.toContain("Check status");
});

it("fences an old mobile project review after a pairing switch and never submits it", async () => {
  const { submit, review } = await renderProjectCreation();
  const response = Promise.withResolvers<Awaited<ReturnType<MobileProjectCreationApi["review"]>>>();
  review.mockReturnValueOnce(response.promise);
  await press("Review project");
  partnerNetworkPresentationKey.mockReturnValue("different-pairing");
  await render();
  expect(review.mock.calls[0]?.[1]?.aborted).toBe(true);
  await act(async () => response.resolve(create(GetProjectCreationReviewResponseSchema, { displayName: "Do not show" })));
  expect(host.textContent).not.toContain("Do not show");
  expect(submit).not.toHaveBeenCalled();
});

it("clears a submitted mobile project draft and confirms replacing a different draft with a failed job", async () => {
  const { submit, list, read } = await renderProjectCreation();
  await type("Project name", "Original");
  await press("Review project");
  await press("Create project");
  await press("New project");
  const name = () => host.querySelector<HTMLInputElement>('input[aria-label="Project name"]')!.value;
  expect(name()).toBe("");
  await type("Project name", "Unfinished");
  const draft = create(ProjectCreationDraftSchema, { backendId: "backend", repositoryUrl: "https://example.org/org/source.git", displayName: "Retry" });
  list.mockResolvedValue([create(ProjectImportJobSchema, { operationId: "previous", draft, serverPath: "/host/Retry",
    state: ProjectImportState.FAILED, failure: ProjectImportFailure.NETWORK_ERROR })]);
  read.mockResolvedValue({ state: "failed", code: "NETWORK_ERROR" });
  await press("Project imports");
  await press("Review and retry");
  await press("Keep editing");
  expect(name()).toBe("Unfinished");
  await press("Project imports");
  await press("Review and retry");
  await press("Discard changes");
  expect(name()).toBe("Retry");
  expect(submit).toHaveBeenCalledOnce();
});

it("resumes a mobile project import from Home, blocks retry while Git exit is uncertain and clears only a terminal record", async () => {
  const { submit, read, list, dismiss } = await renderProjectCreation("home", ["old"]);
  expect(read.mock.calls[0]?.[0]).toBe("old");
  const draft = create(ProjectCreationDraftSchema, { backendId: "backend", repositoryUrl: "https://example.org/org/repo" });
  const job = create(ProjectImportJobSchema, { operationId: "old", state: ProjectImportState.FAILED, failure: ProjectImportFailure.TIMEOUT,
    draft, serverPath: "/host/repo", exitUnconfirmed: true });
  list.mockResolvedValueOnce([job]);
  read.mockResolvedValue({ state: "failed", code: "TIMEOUT" });
  await press("Check status");
  expect(host.textContent).toContain("Check that Git stopped");
  expect(host.textContent).not.toContain("Review and retry");
  await press("Clear record");
  expect(dismiss.mock.calls[0]?.[0]).toBe("old");
  expect(host.textContent).toContain("No recent imports");
  expect(submit).not.toHaveBeenCalled();
});

async function renderProjectSettings(empty = false, remote = false, root = "/original") {
  const target = create(TargetSchema, { targetId: "project", backendId: "backend", workspaceId: "work", state: TargetState.ACTIVE,
    displayName: "Project", projectNotificationsMuted: false, projectDirectoryReviewAvailable: true, projectArtworkAvailable: true,
    location: { kind: { case: "serviceNode", value: {} } },
    version: { revision: { value: 31n } } });
  const workspace = create(WorkspaceDescriptorSchema, { targetId: target.targetId, workspaceId: "work", displayName: "Project",
    kind: WorkspaceKind.USER_PROJECT, serverPathDisplay: root, trusted: true });
  const ssh = { hostId: "builder", hostTargetId: "origin", workspaceRoot: "/remote" };
  if (remote) {
    target.projectDirectoryReviewAvailable = false;
    target.sshProjectDirectoryReviewAvailable = true;
    target.location = create(TargetSchema, { location: { kind: { case: "sshHost", value: {
      hostId: ssh.hostId, hostTargetId: ssh.hostTargetId, workspaceRootDisplay: ssh.workspaceRoot } } } }).location!;
    workspace.location = target.location;
  }
  const owner = create(SnapshotSchema, { ...state.owner!, targets: [target], workspaces: [workspace],
    sessions: empty ? [] : state.owner!.sessions.filter(session => session.projectId === target.targetId) });
  const save = vi.fn<MobileProjectApi["save"]>().mockResolvedValue("saved");
  const artwork = vi.fn<NonNullable<MobileProjectApi["artwork"]>>().mockImplementation(async online => online
    ? { kind: "github", candidate: true, image: "data:image/png;base64,AAAA", source: "https://github.com/joko" } : { kind: "none" });
  const prior = { reviewKey: "sha256:" + "f".repeat(64), canAdd: true, runtimeRefreshPending: false, ...(remote && { ssh }),
    directories: [{ serverPath: "/archive", access: ExtraDirectoryAccess.READ_ONLY }] } as const;
  const api: MobileProjectApi = { ownerKey: "connection-one", target, workspace, pending: false, save, artwork,
    review: async () => prior,
    browse: async path => create(ListProjectDirectoriesResponseSchema, { path: path || "/host", parentPath: path ? "/host" : "/",
      directories: path ? [] : [{ name: "work", path: "/host/work" }, { name: "work ", path: "/host/work " }] }) };
  projectApi.mockImplementation(id => id === target.targetId ? api : undefined);
  projectPresentationKey.mockImplementation(id => id === target.targetId ? "original" : undefined);
  await render({ state: { ...state, owner, detail: owner }, host: "home" });
  if (empty) await press(message("home.display"));
  await press("Project settings for Project");
  return { save, artwork, prior, api };
}

it("keeps a padded project root visible and refuses padded additional directories without choosing their sibling", async () => {
  const { save } = await renderProjectSettings(false, false, "/original ");
  expect(host.textContent).toContain('"/original "');
  await press("Add directory");
  await press('"work "');
  expect(host.textContent).toContain('"/host/work "');
  expect(button("Choose this directory").disabled).toBe(true);
  expect(host.textContent).toContain("trailing spaces");
  await press("Cancel");
  expect(button("Save").disabled).toBe(true);
  expect(save).not.toHaveBeenCalled();
});

it("keeps the SSH Host and its path visible while choosing and confirming mobile project directories", async () => {
  const { save, prior } = await renderProjectSettings(false, true);
  expect(host.textContent).toContain("SSH · builder · /remote");
  expect(host.textContent).not.toContain("/original");
  await press("Add directory");
  expect(host.textContent).toContain("SSH · builder");
  await press("work");
  await press("Choose this directory");
  await press("Review changes");
  expect(host.textContent).toContain("SSH · builder · /remote");
  expect(host.textContent).toContain("/host/work · Read and write");
  await press("Confirm and save");
  expect(save.mock.calls[0]![0]).toEqual({ directoryChange: { review: prior, next: [...prior.directories,
    { serverPath: "/host/work", access: ExtraDirectoryAccess.READ_WRITE }] } });
});

it("edits the original mobile project in Home, reviewing read-only and new directory access with the icon and mute change", async () => {
  const { save, prior } = await renderProjectSettings();
  expect(button("Save").disabled).toBe(true);
  await type("Project name", " Field ");
  await press("Edit icon");
  await type("Search symbols", "rock");
  await press("Rocket");
  await press("Color gradient-ocean");
  expect(host.querySelector('[data-symbol="Rocket"]')?.getAttribute("data-icon-color")).toMatch(/^url\(#project.+\)$/u);
  await press("Use icon");
  await press("Mute completion notifications");
  await press("Add directory");
  await press("work");
  await press("Choose this directory");
  await press("Move up");
  await press("Review changes");
  expect(host.textContent).toContain("/host/work · Read and write");
  expect(host.textContent).toContain("/archive · Read only");
  expect(save).not.toHaveBeenCalled();
  await press("Confirm and save");
  expect(save).toHaveBeenCalledOnce();
  expect(save.mock.calls[0]![0]).toEqual({ displayName: "Field", projectIcon: "symbol:Rocket:gradient-ocean", projectNotificationsMuted: true,
    directoryChange: { review: prior, next: [{ serverPath: "/host/work", access: ExtraDirectoryAccess.READ_WRITE }, ...prior.directories] } });
  expect(host.textContent).not.toContain("Edit icon");
});

it("limits online artwork for an empty mobile project to a confirmed lookup and a separately selected candidate", async () => {
  const { save, artwork } = await renderProjectSettings(true);
  await press("Edit icon");
  await press("Look online");
  expect(artwork.mock.calls.every(([online]) => !online)).toBe(true);
  await press("Allow once");
  expect(artwork.mock.calls.filter(([online]) => online)).toHaveLength(1);
  expect(host.textContent).toContain("https://github.com/joko");
  await press("Use icon");
  expect(button("Save").disabled).toBe(true);
  await press("Edit icon");
  await press("Look online");
  await press("Allow once");
  await press("Select this image");
  await press("Use icon");
  expect(save).not.toHaveBeenCalled();
  await press("Save");
  expect(save.mock.calls[0]![0]).toEqual({ projectIcon: "data:image/png;base64,AAAA" });
});

it("keeps a mobile project photo across the system picker but discards the draft on authority retirement", async () => {
  const { save, api } = await renderProjectSettings();
  let deliver!: (value: { base64: string }) => void;
  projectPhoto.mockReturnValue(new Promise(resolve => { deliver = resolve; }));
  await press("Edit icon");
  await press("Choose photo");
  const signal = projectPhoto.mock.calls[0]![0];
  projectApi.mockReturnValue(undefined);
  await render();
  expect(signal.aborted).toBe(false);
  await act(async () => deliver({ base64: "AAAA" }));
  projectApi.mockReturnValue(api);
  await render();
  await press("Use icon");
  expect(button("Save").disabled).toBe(false);
  await press("Close");
  await press("Keep editing");
  projectPresentationKey.mockReturnValue("another-pairing");
  await render();
  expect(host.textContent).not.toContain("Edit icon");
  expect(save).not.toHaveBeenCalled();
});

it("requires a review before clearing every mobile project directory and never resends an unknown save", async () => {
  const { save } = await renderProjectSettings();
  save.mockResolvedValue("pending");
  await press("Remove"); await press("Review changes");
  expect(host.textContent).toContain("Remove all additional directories");
  await press("Back to editing");
  expect(save).not.toHaveBeenCalled();
  await press("Review changes"); await press("Confirm and save");
  expect(save.mock.calls[0]![0].directoryChange?.next).toEqual([]);
  expect(button("Review changes").disabled).toBe(true);
  reconcile.mockClear();
  await press("Check status");
  expect(reconcile).toHaveBeenCalledOnce();
  expect(save).toHaveBeenCalledOnce();
});

it("blocks an edited mobile project after a concurrent target change and confirms discarding the draft", async () => {
  const { api, save } = await renderProjectSettings();
  await type("Project name", "Draft");
  const target = create(TargetSchema, { ...api.target, version: { ...api.target.version!, revision: create(RevisionSchema, { value: 32n }) } });
  projectApi.mockReturnValue({ ...api, target });
  await render();
  expect(button("Save").disabled).toBe(true);
  await press("Reload"); await press("Keep editing");
  expect((host.querySelector('input[aria-label="Project name"]') as HTMLInputElement).value).toBe("Draft");
  await press("Close"); await press("Discard changes");
  expect(host.textContent).not.toContain("Edit icon");
  expect(save).not.toHaveBeenCalled();
});

function unreadTaskProjection() {
  const original = state.owner!;
  const attentionCursor = create(EventCursorSchema, { generation: 8n, sequence: 6n, opaqueToken: "task-attention-6" });
  const backend = create(BackendDescriptorSchema, { backendId: "backend", capabilities: create(CapabilityManifestSchema, {
    capabilities: [create(CapabilitySchema, { name: "session.attention", support: CapabilitySupport.SUPPORTED })]
  }) });
  const owner = create(SnapshotSchema, { ...original, server: create(ServerInfoSchema, { serverId: "node" }),
    scope: create(SnapshotScopeSchema, { kind: { case: "owner", value: create(OwnerSnapshotScopeSchema) } }),
    backends: [backend],
    sessions: original.sessions.map(session => session.sessionId !== "current" ? session : create(SessionSchema, { ...session,
      attention: create(SessionAttentionSchema, { kind: SessionAttentionKind.DONE, unread: true, attentionCursor }) })) });
  const detail = create(SnapshotSchema, { ...owner,
    scope: create(SnapshotScopeSchema, { kind: { case: "session", value: create(SessionSnapshotScopeSchema, { sessionId: "current" }) } }),
    resumeCursor: create(EventCursorSchema, { generation: original.generation, sequence: 8n, opaqueToken: "snapshot-8" }),
    timeline: [create(EventSchema, { eventId: "original-answer", identity: { sessionId: "current" },
      cursor: { generation: original.generation, sequence: 5n, opaqueToken: "original-answer-5" },
      payload: { kind: { case: "messageCompleted", value: { messageId: "answer", role: MessageRole.ASSISTANT,
        blocks: [{ content: { case: "text", value: "The original answer is ready." } }] } } } })] });
  return { owner, detail, attentionCursor };
}

it.each([SessionAttentionKind.DONE, SessionAttentionKind.ERROR])("keeps the original unread dot and cursor during a new turn (%s)", async kind => {
  const { owner, attentionCursor } = unreadTaskProjection();
  const current = owner.sessions.find(item => item.sessionId === "current")!;
  current.state = SessionState.RUNNING;
  current.attention!.kind = kind;
  await render({ state: { ...state, owner } });
  const task = button("Open task Alpha");
  expect(task.getAttribute("aria-description")).toBe("Unread task");
  expect(task.querySelector('[data-testid="session-unread-dot"]')).not.toBeNull();
  expect(acknowledgeSessionAttention).not.toHaveBeenCalled();
  await option("Mark as read");
  expect(acknowledgeSessionAttention).toHaveBeenCalledExactlyOnceWith("profile/1", "current",
    expect.objectContaining({ kind, cursor: expect.objectContaining(attentionCursor) }), { kind: "manual" });
});

it("marks a read task unread only through the original owner and session", async () => {
  const { owner } = unreadTaskProjection();
  const task = owner.sessions.find(item => item.sessionId === "current")!;
  task.manualUnreadSupported = true;
  task.attention!.unread = false;
  task.attention!.readThroughCursor = task.attention!.attentionCursor;
  await render({ state: { ...state, owner } });
  await option("Mark as unread");
  expect(markSessionUnread).toHaveBeenCalledExactlyOnceWith("profile/1", task);
  expect(acknowledgeSessionAttention).not.toHaveBeenCalled();
});

it("shows unread task attention and sends the menu action for its original cursor", async () => {
  const { owner, attentionCursor } = unreadTaskProjection();
  await render({ state: { ...state, owner } });
  expect(button("Open task Alpha").getAttribute("aria-description")).toBe("Unread task");
  await option("Mark as read");
  expect(acknowledgeSessionAttention).toHaveBeenCalledExactlyOnceWith("profile/1", "current", expect.objectContaining({
    kind: SessionAttentionKind.DONE, cursor: expect.objectContaining(attentionCursor)
  }), { kind: "manual" });
});

it.each([false, true])("shows the unread scheduled outcome on the original offline inbox row (inbox %s)", async taskInbox => {
  const { owner } = unreadTaskProjection();
  const task = create(SessionSchema, { ...owner.sessions.find(item => item.sessionId === "current")!, backendId: "backend", targetId: "target",
    attention: undefined, nativeBinding: create(NativeSessionBindingSchema, { runtimeGeneration: 7n }),
    lastActivityAt: create(TimestampSchema, { seconds: 1n }), inboxCompletion: create(SessionInboxCompletionSchema, { retentionKey: "binding", keepOpen: true }) });
  owner.sessions = [task];
  const schedule = create(ScheduleSchema, { scheduleId: "bound", sessionId: task.sessionId, state: ScheduleState.ENABLED,
    recentRuns: [{ triggerId: "42", sessionId: task.sessionId, outcome: ScheduleRunOutcome.FAILED, finishedAt: { seconds: 3n } },
      { triggerId: "43", sessionId: "another", outcome: ScheduleRunOutcome.FAILED, finishedAt: { seconds: 4n } }] });
  owner.schedules = [schedule];
  canQueueOfflineInbox.mockReturnValue(true);
  const show = () => render({ state: { ...state, status: "offline", owner: create(SnapshotSchema, { ...owner,
    schedules: [create(ScheduleSchema, { ...schedule })] }) }, viewState: { ...viewState, taskInbox } });
  const row = () => button("Open task Alpha");
  await show();
  expect(row().getAttribute("aria-description")).toBe("Unread task · Scheduled run failed");
  expect(row().textContent).toContain("Scheduled run failed");
  expect(row().querySelector('[data-testid="session-unread-dot"]')).not.toBeNull();
  await option("Mark as read");
  expect(markInboxRead.mock.calls[0]).toMatchObject(["profile/1/offline", { sessionId: "current",
    choice: { cursor: undefined, runs: [{ scheduleId: "bound", triggerId: "42" }] } }]);
  schedule.recentRuns[0]!.outcome = ScheduleRunOutcome.SUCCEEDED;
  await show();
  expect(row().getAttribute("aria-description")).toBe("Unread task · Scheduled run completed");
  expect(row().textContent).toContain("Scheduled run completed");
  schedule.recentRuns[0]!.readAt = create(TimestampSchema, { seconds: 5n });
  await show();
  expect(row().getAttribute("aria-description")).toBeNull();
  expect(row().querySelector('[data-testid="session-unread-dot"]')).toBeNull();
  expect(row().textContent).not.toContain("Scheduled run completed");
  expect(acknowledgeSessionAttention).not.toHaveBeenCalled();
  expect(setSessionPinned).not.toHaveBeenCalled();
});

it("offers the same original cursor for offline inbox swipes and manual reads without archiving or pinning", async () => {
  const { owner } = unreadTaskProjection();
  const session = create(SessionSchema, { ...owner.sessions.find(task => task.sessionId === "current")!, backendId: "backend", targetId: "target",
    nativeBinding: create(NativeSessionBindingSchema, { runtimeGeneration: 7n }), lastActivityAt: create(TimestampSchema, { seconds: 1n }),
    inboxCompletion: create(SessionInboxCompletionSchema, { retentionKey: "binding" }) });
  owner.sessions = [session];
  canQueueOfflineInbox.mockReturnValue(true);
  await render({ state: { ...state, status: "offline", owner } });
  const section = homeListProps.sections.find(row => row.data.length)!;
  const element = homeListProps.renderItem({ section, item: section.data[0], index: 0 }) as {
    props: import("./SwipeableSessionRow").SwipeableSessionRowProps };
  expect(element.props.disabled).toBe(false);
  expect(element.props.inbox?.offline).toBe(true);
  await act(async () => element.props.onMarkRead!(session));
  await option("Mark as read");
  expect(markInboxRead).toHaveBeenCalledTimes(2);
  expect(markInboxRead.mock.calls[0]).toEqual(markInboxRead.mock.calls[1]);
  expect(markInboxRead.mock.calls[0]).toMatchObject(["profile/1/offline", { sessionId: "current", retentionKey: "binding",
    generation: "7", choice: { cursor: { sequence: "6", opaqueToken: "task-attention-6", error: false }, runs: [] } }]);
  expect(acknowledgeSessionAttention).not.toHaveBeenCalled();
  expect(setSessionArchived).not.toHaveBeenCalled();
  expect(setSessionPinned).not.toHaveBeenCalled();
  expect(queueOfflineInbox).not.toHaveBeenCalled();
});

it("wakes a Partner conversation online without offering ordinary completion or an offline change", async () => {
  const { owner } = unreadTaskProjection();
  const session = owner.sessions.find(item => item.sessionId === "current")!;
  session.inboxSnoozeAllowed = false; session.partnerSnoozeAllowed = true;
  session.nativeBinding = create(NativeSessionBindingSchema, { runtimeGeneration: 7n });
  session.snooze = create(SessionSnoozeSchema, { setAt: { seconds: 1n } });
  owner.sessions = [session];
  await render({ state: { ...state, owner }, viewState: { ...viewState, taskInbox: true } });
  const hasAction = (label: string) => Array.from(host.querySelectorAll("button")).some(button =>
    button.getAttribute("aria-label") === label || button.textContent === label);
  expect(hasAction(message("taskInbox.done"))).toBe(false);
  await option(message("taskInbox.wake"));
  expect(setSessionSnooze).toHaveBeenCalledExactlyOnceWith("current", "wake");
  canQueueOfflineInbox.mockReturnValue(true);
  await render({ state: { ...state, status: "offline" } });
  await press(mobileMessage("en", "home.optionsFor", { name: "Alpha" }));
  expect(hasAction(message("taskInbox.wake"))).toBe(false);
  expect(queueOfflineInbox).not.toHaveBeenCalled();
});

it("wires the inbox swipe actions to original completion, wake and offline reopen without archiving a worktree", async () => {
  const { owner } = unreadTaskProjection();
  const task = owner.sessions.find(item => item.sessionId === "current")!;
  const session = create(SessionSchema, { ...task, pinned: false, attention: undefined, inboxSnoozeAllowed: true,
    nativeBinding: create(NativeSessionBindingSchema, { runtimeGeneration: 7n }), lastActivityAt: create(TimestampSchema, { seconds: 1n }),
    snooze: create(SessionSnoozeSchema, { setAt: { seconds: 1n } }),
    inboxCompletion: create(SessionInboxCompletionSchema, { keepOpen: true, showCompleted: false, retentionKey: "lease-1" }) });
  owner.sessions = [session];
  const swipe = () => {
    const section = homeListProps.sections.find(row => row.data.length)!;
    const element = homeListProps.renderItem({ section, item: section.data[0], index: 0 }) as {
      props: import("./SwipeableSessionRow").SwipeableSessionRowProps };
    return element.props.inbox!;
  };
  await render({ state: { ...state, owner }, viewState: { ...viewState, taskInbox: true } });
  expect(swipe().snooze?.label).toBe("taskInbox.wake");
  await act(async () => swipe().snooze!.press());
  expect(setSessionSnooze).toHaveBeenCalledExactlyOnceWith("current", "wake");
  expect(swipe().primary).toMatchObject({ label: "taskInbox.done", disabled: false });
  await act(async () => swipe().primary!.press());
  expect(completeRetainedInboxTask).toHaveBeenCalledExactlyOnceWith("current", 7n, 1_000,
    { keepOpen: true, showCompleted: false, retentionKey: "lease-1" });
  const retained = create(SessionSchema, { ...session, snooze: undefined,
    inboxCompletion: create(SessionInboxCompletionSchema, { keepOpen: true, showCompleted: true, handledAt: { seconds: 20n }, retentionKey: "lease-2" }) });
  canQueueOfflineInbox.mockReturnValue(true);
  await render({ state: { ...state, status: "offline", owner: create(SnapshotSchema, { ...owner, sessions: [retained] }) } });
  expect(swipe().offline).toBe(true);
  expect(swipe().primary).toMatchObject({ label: "taskInbox.reopen", disabled: false });
  expect(swipe().snooze).toBeUndefined();
  await act(async () => swipe().primary!.press());
  expect(queueOfflineInbox).toHaveBeenCalledExactlyOnceWith("current", 7n, "reopen",
    { keepOpen: true, showCompleted: true, handledAt: 20_000, retentionKey: "lease-2" });
  expect(prepareSessionArchive).not.toHaveBeenCalled();
  expect(setSessionArchived).not.toHaveBeenCalled();
});

it("reopens a retained worktree with the exact offline inbox receipt and never archives it", async () => {
  const { owner } = unreadTaskProjection();
  const task = owner.sessions.find(item => item.sessionId === "current")!;
  const session = create(SessionSchema, { ...task, pinned: false, attention: undefined, inboxSnoozeAllowed: true,
    nativeBinding: create(NativeSessionBindingSchema, { runtimeGeneration: 7n }), lastActivityAt: create(TimestampSchema, { seconds: 1n }),
    inboxCompletion: create(SessionInboxCompletionSchema, { keepOpen: true, showCompleted: true, handledAt: { seconds: 20n }, retentionKey: "lease-1" }) });
  owner.sessions = [session];
  await render({ state: { ...state, owner }, viewState: { ...viewState, taskInbox: true } });
  await press(message("taskInbox.reopen"));
  const expected = { keepOpen: true, showCompleted: true, handledAt: 20_000, retentionKey: "lease-1" };
  expect(completeRetainedInboxTask).toHaveBeenCalledExactlyOnceWith("current", 7n, 1_000, expected);
  canQueueOfflineInbox.mockReturnValue(true);
  await render({ state: { ...state, status: "offline" } });
  await press(message("taskInbox.reopen"));
  expect(queueOfflineInbox).toHaveBeenCalledExactlyOnceWith("current", 7n, "reopen", expected);
  expect(prepareSessionArchive).not.toHaveBeenCalled();
  expect(setSessionArchived).not.toHaveBeenCalled();
});

it("shows the inbox clearing acknowledgement only after the final Done succeeds in the same foreground view", async () => {
  const { owner } = unreadTaskProjection();
  const session = owner.sessions.find(item => item.sessionId === "current")!;
  session.pinned = true; session.inboxSnoozeAllowed = true; owner.sessions = [session];
  let settle!: (ok: boolean) => void;
  completeRetainedInboxTask.mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }));
  await render({ state: { ...state, owner }, viewState: { ...viewState, taskInbox: true } });
  await press(message("taskInbox.done"));
  await render({ state: { ...state, owner: create(SnapshotSchema, { ...owner, sessions: [] }) } });
  expect(host.textContent).toContain(message("taskInbox.caughtUp"));
  expect(host.textContent).not.toContain(message("taskInbox.cleared"));
  await act(async () => { settle(true); });
  expect(host.textContent).toContain(message("taskInbox.cleared"));
});

it("keeps an archived collaboration Worker out of Home lists and disables Restore in search history", async () => {
  const owner = state.owner!;
  const archived = owner.sessions.find(session => session.sessionId === "archived")!;
  const active = create(SessionSchema, { ...archived, sessionId: "active-worker", displayName: "Active Worker",
    archived: false, collaborationWorker: true });
  archived.collaborationWorker = true;
  await render({ state: { ...state, owner: create(SnapshotSchema, { ...owner, sessions: [...owner.sessions, active] }) } });
  expect(host.querySelector('button[aria-label="Open task Active Worker"]')).toBeNull();
  await render({ viewState: { ...viewState, statusFilter: "archived" } });
  expect(host.querySelector('button[aria-label="Open task Past"]')).toBeNull();
  await render({ viewState: { ...viewState, statusFilter: "archived", search: "Past" } });
  expect(button("Open task Past")).toBeDefined();
  await press(mobileMessage("en", "home.optionsFor", { name: "Past" }));
  expect(button(message("common.restore")).disabled).toBe(true);
  await press(message("common.restore"));
  expect(setSessionArchived).not.toHaveBeenCalled();
});

it.each(["pinned", "subscribed", "generated"] as const)("keeps a %s task when Done marks it read and queues the same offline inbox choice", async source => {
  const { owner } = unreadTaskProjection();
  const session = owner.sessions.find(item => item.sessionId === "current")!;
  session.pinned = source === "pinned";
  session.inboxSnoozeAllowed = true;
  session.nativeBinding = create(NativeSessionBindingSchema, { runtimeGeneration: 7n });
  session.lastActivityAt = create(TimestampSchema, { seconds: 1n });
  if (source === "subscribed") {
    session.attention = undefined;
    owner.schedules.push(create(ScheduleSchema, {
      scheduleId: "bound", sessionId: session.sessionId, state: ScheduleState.ENABLED,
      recentRuns: [{ sessionId: session.sessionId, outcome: ScheduleRunOutcome.FAILED, finishedAt: { seconds: 3n } },
        { sessionId: "other", outcome: ScheduleRunOutcome.SUCCEEDED, finishedAt: { seconds: 5n } }]
    }));
  } else {
    session.attention!.updatedAt = create(TimestampSchema, { seconds: 2n });
    if (source === "generated") {
      session.automationOrigin = create(SessionAutomationOriginSchema, { scheduleId: "fresh" });
      owner.schedules.push(create(ScheduleSchema, { scheduleId: "fresh", state: ScheduleState.ENABLED }));
    }
  }
  await render({ state: { ...state, owner }, viewState: { ...viewState, taskInbox: true } });
  await press(message("taskInbox.done"));
  expect(completeRetainedInboxTask).toHaveBeenCalledExactlyOnceWith(session.sessionId, 7n, source === "subscribed" ? 3_000 : 2_000);
  expect(prepareSessionArchive).not.toHaveBeenCalled();

  canQueueOfflineInbox.mockReturnValue(true);
  await render({ state: { ...state, status: "offline" } });
  await press(message("taskInbox.done"));
  expect(queueOfflineInbox).toHaveBeenCalledExactlyOnceWith(session.sessionId, 7n, "complete");
  await press(mobileMessage("en", "home.optionsFor", { name: "Alpha" }));
  expect(button(message("common.archive")).disabled).toBe(true);
});

it.each(["home", "drawer"] as const)("restores the original %s scroll after the list remounts with its viewport and content", async hostKind => {
  const scrollOffsets = new Map<string, number>();
  await render({ host: hostKind, scrollOffsets });
  const previous = homeListProps;
  await act(async () => previous.onScroll({ nativeEvent: { contentOffset: { y: 420 } } }));
  await act(async () => root.render(null));
  previous.onScroll({ nativeEvent: { contentOffset: { y: 900 } } });
  await render();
  const restored = homeListProps;
  await act(async () => {
    restored.onScroll({ nativeEvent: { contentOffset: { y: 0 } } });
    restored.onContentSizeChange(400, 700);
    restored.onLayout({ nativeEvent: { layout: { height: 360 } } });
  });
  expect(scrollHomeTo).not.toHaveBeenCalled();
  await act(async () => {
    restored.onContentSizeChange(400, 1_400);
    restored.onContentSizeChange(400, 1_450);
  });
  expect(scrollHomeTo).toHaveBeenCalledExactlyOnceWith({ y: 420, animated: false });

  scrollHomeTo.mockClear();
  await render({ state: { ...state, activeProfileId: "another-owner" } });
  await act(async () => {
    homeListProps.onLayout({ nativeEvent: { layout: { height: 360 } } });
    homeListProps.onContentSizeChange(400, 1_450);
  });
  expect(scrollHomeTo).not.toHaveBeenCalled();
});

it("does not reposition the already mounted task list when the selected task changes", async () => {
  await render({ host: "persistent", scrollOffsets: new Map() });
  await act(async () => homeListProps.onScroll({ nativeEvent: { contentOffset: { y: 420 } } }));
  await render({ currentSessionId: "other" });
  await act(async () => {
    homeListProps.onLayout({ nativeEvent: { layout: { height: 360 } } });
    homeListProps.onContentSizeChange(400, 1_450);
  });
  expect(scrollHomeTo).not.toHaveBeenCalled();
});

it("follows consecutive paired updates through a slow phone save and an outstanding file release", async () => {
  const { ComposerDraftStateSchema, PairedComposerDraftSchema, pairedDraftBytes } = await import("@joko/contracts");
  const { createHash } = await import("node:crypto");
  const identity = { profileId: "profile" };
  const receipt = (next?: import("@joko/connection-transport").DraftCheckpoint) =>
    newTaskDrafts.pairedCheckpoint(identity, "node/form", () => true, next);
  const digest = (body: import("@joko/contracts").PairedComposerDraft) =>
    createHash("sha256").update(pairedDraftBytes(undefined, body)).digest("hex");
  const remote = (revision: bigint, text: string) => {
    const draft = create(PairedComposerDraftSchema, { spans: [{ value: { case: "text", value: text } }] });
    return create(ComposerDraftStateSchema, { revision, draft, digest: digest(draft) });
  };
  const data = Uint8Array.of(65), fileName = "note.txt", mediaType = "text/plain";
  const attachment = { state: "local", kind: "file", attachmentId: "prior-file", fileName, mediaType, byteSize: 1,
    sha256Hex: createHash("sha256").update(data).digest("hex"), capturedAtUnixMs: 1 } as const;
  newTaskDrafts.save(identity, { targetId: "", name: "Phone title",
    input: { ...plainTextMobileComposerDraft(""), attachments: [attachment] } });
  await newTaskDrafts.flush(identity);
  await receipt({ revision: "1", digest: digest(create(PairedComposerDraftSchema, { files: [{ name: fileName, mediaType, data }] })) });

  let head = remote(2n, "First"), resumeSave!: () => void, release!: () => void;
  const saving = new Promise<void>(resolve => { resumeSave = resolve; });
  const releasing = new Promise<void>(resolve => { release = resolve; });
  const write = vi.fn(), checkpoint = vi.fn(receipt);
  openNewComposerDraft.mockReturnValue({ writePatch: vi.fn(), read: async () => head, checkpoint, write });
  removePairedFile.mockReturnValueOnce(releasing);
  const save = vi.spyOn(newTaskDrafts.driver, "setItem").mockImplementationOnce(async (key, value) => {
    await saving;
    newTaskDraftValues.set(key, value);
  });
  onTestFinished(async () => {
    resumeSave(); release(); save.mockRestore(); removePairedFile.mockReset(); openNewComposerDraft.mockReset();
    await newTaskDrafts.clear(identity, true);
  });
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  await act(async () => root.render(createElement(NewTaskScreen, {
    colors, state, locale: "en", onBack, onCreated: onNew, onImportedExistingTask() {}, showIncomingShareEmpty: false
  })));
  await advance(600);
  expect(newTaskDrafts.readSync(identity)?.input.text).toBe("First");
  expect((await newTaskDrafts.readDurable(identity))?.input.attachments).toEqual([attachment]);
  expect(removePairedFile).not.toHaveBeenCalled();
  head = remote(3n, "Second");
  await advance(600);
  expect(openNewComposerDraft).toHaveBeenCalledTimes(1);
  resumeSave();
  await advance(1);
  expect(removePairedFile).toHaveBeenCalledWith("profile", attachment);
  expect((await newTaskDrafts.readDurable(identity))?.input.text).toBe("Second");
  expect(composerProps.draft.text).toBe("Second");
  expect(await receipt()).toEqual({ revision: "3", digest: head.digest });
  head = remote(4n, "Second");
  await advance(600);
  expect(await receipt()).toEqual({ revision: "4", digest: head.digest });
  head = create(ComposerDraftStateSchema, { revision: 5n });
  await advance(3000);
  release();
  await advance(1);
  expect(await receipt()).toEqual({ revision: "5", digest: "" });
  expect(checkpoint.mock.calls.flatMap(([value]) => value ? [value.revision] : [])).toEqual(["2", "3", "4", "5"]);
  expect((await newTaskDrafts.readDurable(identity))?.input.text).toBe("");
  expect(newTaskDrafts.readSync(identity)?.name).toBe("Phone title");
  expect(write).not.toHaveBeenCalled();
  expect(createNewTask).not.toHaveBeenCalled();
});

it("pushes the selected phone copy from the ordinary new form without creating a task", async () => {
  const { ComposerDraftStateSchema, PairedComposerDraftSchema, pairedDraftBytes } = await import("@joko/contracts");
  const { createHash } = await import("node:crypto");
  const body = create(PairedComposerDraftSchema, { spans: [{ value: { case: "text", value: "Phone input" } }] });
  const digest = createHash("sha256").update(pairedDraftBytes(undefined, body)).digest("hex");
  const write = vi.fn(async () => create(ComposerDraftStateSchema, { revision: 5n, digest }));
  openNewComposerDraft.mockReturnValue({ writePatch: vi.fn(), read: async () => create(ComposerDraftStateSchema, { revision: 4n, digest: "a".repeat(64) }),
    checkpoint: async () => undefined, write });
  onTestFinished(() => { openNewComposerDraft.mockReset(); });
  const identity = { profileId: "profile" };
  newTaskDrafts.save(identity, { targetId: "", name: "Phone title", input: plainTextMobileComposerDraft("Phone input") });
  const show = (showIncomingShareEmpty: boolean) => act(async () => root.render(createElement(NewTaskScreen, {
    colors, state, locale: "en", onBack, onCreated: onNew, onImportedExistingTask() {}, showIncomingShareEmpty
  })));
  await show(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(800); });
  expect(openNewComposerDraft).not.toHaveBeenCalled();
  await show(false);
  await act(async () => { await vi.advanceTimersByTimeAsync(800); });
  expect(write).not.toHaveBeenCalled();
  await press("Keep this version");
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(write).toHaveBeenCalledWith(4n, body);
  expect(newTaskDrafts.readSync(identity)?.name).toBe("Phone title");
  expect(createNewTask).not.toHaveBeenCalled();
});

function prepareUnboundShare() {
  const paired = (profileId: string): MobileState => {
    const origin = "https://" + profileId + ".example", serverId = "node-" + profileId;
    const connectionId = "connection-" + profileId, deviceId = "phone-" + profileId;
    const owner = create(SnapshotSchema, { ...state.owner!, server: create(ServerInfoSchema, { serverId, apiVersion: "v1" }),
      scope: create(SnapshotScopeSchema, { kind: { case: "owner", value: create(OwnerSnapshotScopeSchema) } }),
      connections: [create(ConnectionSchema, { connectionId, connectionProfileId: profileId, deviceId, state: ConnectionState.CONNECTED })],
      devices: [create(DeviceSchema, { deviceId, kind: DeviceKind.MOBILE, connectionIds: [connectionId] })] });
    return { ...state, activeProfileId: profileId, origin, owner, detail: owner,
      node: { serverId, displayName: "Node", version: "1", apiVersion: "v1", health: 1, pairingEnabled: true },
      saved: [{ profileId, origin, serverId, connectionId, deviceId, displayName: "Node",
        credentialState: "available", pendingOperations: [], automatic: false }] };
  };
  const batch: MobileIncomingShareReadyBatch = { status: "ready", batchId: "share", orderKey: "1", createdAtUnixMs: 1,
    overflowCount: 0, items: [{ state: "ready", kind: "text", itemId: "note", ordinal: 0, text: "Review this",
      byteSize: 11, sha256Hex: "b".repeat(64) }] };
  incomingShareSnapshot = { supported: true, busy: false, batch };
  bindIncomingShare.mockReset().mockResolvedValue(undefined);
  claimIncomingShare.mockReset();
  const epoch = vi.spyOn(client, "sessionAttentionOwnerKey").mockReturnValue("A/1");
  onTestFinished(() => { epoch.mockRestore(); });
  const show = async (next: MobileState) => {
    state = next;
    await act(async () => root.render(createElement(NewTaskScreen, { colors, state, locale: "en", onBack, onCreated: onNew,
      onImportedExistingTask() {}, showIncomingShareEmpty: true })));
  };
  return { a: paired("profile"), b: paired("another"), batch, epoch, show, label: message("incoming.useConnection") };
}

it("binds only on a fresh share press, not a queued press from A after switching to B or back to A", async () => {
  const { a, b, epoch, show, label } = prepareUnboundShare();
  await show(a);
  const first = button(label);
  expect(first.disabled).toBe(false);
  const pressA = nativePresses.get(first)!;
  epoch.mockReturnValue("B/2");
  await show(b);
  expect(button(label)).not.toBe(first);
  expect(button(label).disabled).toBe(false);
  await act(async () => pressA());
  expect(bindIncomingShare).not.toHaveBeenCalled();
  epoch.mockReturnValue("A/3");
  await show(a);
  await act(async () => pressA());
  expect(bindIncomingShare).not.toHaveBeenCalled();
  await press(label);
  expect(bindIncomingShare).toHaveBeenCalledExactlyOnceWith("share", "profile");
  expect(claimIncomingShare).not.toHaveBeenCalled();
  expect(createNewTask).not.toHaveBeenCalled();
  expect(sendTask).not.toHaveBeenCalled();
});

it("switches a shared batch to a saved computer only from its current unbound preview", async () => {
  const { a, b, batch, epoch, show } = prepareUnboundShare();
  const other = { ...b.saved[0]!, displayName: "Second computer" };
  const first = { ...a, saved: [...a.saved, other] };
  await show(first);
  const stalePress = nativePresses.get(button(other.displayName))!;

  state = { ...first, saved: [...a.saved, { ...other, credentialState: "missing" }] };
  await act(async () => stalePress());
  expect(connectSaved).not.toHaveBeenCalled();

  epoch.mockReturnValue("B/2");
  await show(b);
  epoch.mockReturnValue("A/3");
  await show(first);
  await act(async () => stalePress());
  expect(connectSaved).not.toHaveBeenCalled();

  incomingShareSnapshot = { ...incomingShareSnapshot, batch: { ...batch, batchId: "replacement" } };
  await show(first);
  const currentPress = nativePresses.get(button(other.displayName))!;
  let release!: () => void;
  connectSaved.mockImplementationOnce(async () => new Promise<void>(resolve => { release = resolve; }));
  await act(async () => { currentPress(); currentPress(); });
  expect(connectSaved).toHaveBeenCalledExactlyOnceWith(other.profileId);
  await act(async () => release());
  expect(bindIncomingShare).not.toHaveBeenCalled();
  expect(claimIncomingShare).not.toHaveBeenCalled();
});

const sessionIdForShare = "same-task";
function withIncomingTask(base: MobileState): MobileState {
  const owner = create(SnapshotSchema, { ...base.owner!,
    sessions: [create(SessionSchema, { sessionId: sessionIdForShare, displayName: "Share recipient", targetId: "project", backendId: "backend" })],
    targets: [create(TargetSchema, { targetId: "project", displayName: "Owned project", backendId: "backend", state: TargetState.ACTIVE })],
    backends: [create(BackendDescriptorSchema, { backendId: "backend", capabilities: create(CapabilityManifestSchema, {
      capabilities: [create(CapabilitySchema, { name: capabilityNames.inputText, support: CapabilitySupport.SUPPORTED })]
    }) })]
  });
  return { ...base, owner, detail: owner };
}

it("revalidates the network share destination in the native chooser before making a claim", async () => {
  const { a, batch, show } = prepareUnboundShare();
  const room = create(PartnerNetworkRoomSchema, { id: "local", hostServerId: "home", selfId: "self", name: "Team",
    joinId: "joining", state: "active", availability: "available", members: [{ id: "self", kind: "human", state: "joined" }] });
  const get = vi.fn(async () => ({ snapshot: { room: { ...room, joinId: "replaced" } } }));
  client.partnerNetworkApi.mockReturnValue({ ownerKey: "live:1", attachmentPicker: { profileId: "profile", shareOwner: "owner" },
    listPartnerNetwork: async () => ({ rooms: [room] }), getPartnerNetwork: get } as unknown as import("./mobile-partner-network").MobilePartnerNetworkApi);
  onTestFinished(() => { client.partnerNetworkApi.mockReset(); });
  incomingShareSnapshot = { ...incomingShareSnapshot, batch: { ...batch, boundProfileId: "profile", batchId: "10000000-0000-4000-8000-000000000001",
    items: [{ state: "ready", kind: "text", itemId: "20000000-0000-4000-8000-000000000002", ordinal: 0, text: "Review this", byteSize: 11,
      sha256Hex: "b".repeat(64) }] } };
  await show(a);
  await press(message("incoming.groupDraft"));
  await press("Team · home / local");
  await press(message("incoming.addToGroup"));
  expect(get).toHaveBeenCalledWith({ roomId: "local", joinId: "joining" }, expect.anything());
  expect(claimIncomingShare).not.toHaveBeenCalled();
  expect(host.textContent).toContain(message("incoming.authorityAdding"));
  expect(host.textContent).toContain(message("incoming.actionFailed"));
});

it("discards a late existing-task selection after the share changes computers", async () => {
  const { a, b, batch, epoch, show } = prepareUnboundShare();
  const sessionId = sessionIdForShare;
  const original = withIncomingTask(a);
  const label = "Share recipient · Owned project · same-tas";
  incomingShareSnapshot = { ...incomingShareSnapshot, batch: { ...batch, boundProfileId: original.activeProfileId! } };
  await show(original);
  await press(message("incoming.existingTaskDraft"));
  let release!: () => void;
  select.mockImplementationOnce(async () => new Promise<void>(resolve => { release = resolve; }));
  await press(label);
  const signal = select.mock.calls[0]?.[1];
  expect(signal?.aborted).toBe(false);
  epoch.mockReturnValue("B/2");
  await show({ ...withIncomingTask(b), selectedId: sessionId });
  expect(signal?.aborted).toBe(true);
  epoch.mockReturnValue("A/3");
  await show({ ...original, selectedId: sessionId });
  await act(async () => release());
  expect(button(label).getAttribute("aria-selected")).toBe("false");
  expect(claimIncomingShare).not.toHaveBeenCalled();
});

it("retires a pending share selection when the user switches to a new-task draft", async () => {
  const { a, batch, show } = prepareUnboundShare();
  const original = withIncomingTask(a);
  incomingShareSnapshot = { ...incomingShareSnapshot, batch: { ...batch, boundProfileId: original.activeProfileId! } };
  await show(original);
  await press(message("incoming.existingTaskDraft"));
  let release!: () => void;
  select.mockImplementationOnce(async () => new Promise<void>(resolve => { release = resolve; }));
  const label = "Share recipient · Owned project · same-tas";
  const queued = nativePresses.get(button(label))!;
  await press(label);
  const signal = select.mock.calls[0]?.[1];
  await press(message("incoming.newTaskDraft"));
  await show({ ...original, selectedId: sessionIdForShare });
  await act(async () => release());
  expect(signal?.aborted).toBe(true);
  expect(button(message("incoming.newTaskDraft")).getAttribute("aria-selected")).toBe("true");
  await act(async () => queued());
  await press(message("incoming.existingTaskDraft"));
  await act(async () => queued());
  expect(select).toHaveBeenCalledOnce();
  expect(claimIncomingShare).not.toHaveBeenCalled();
});

it("rechecks the chosen partner on return from a shared task selection", async () => {
  const { a, batch, show } = prepareUnboundShare();
  const original = withIncomingTask(a);
  const { mobilePartnerRosterSourceKey, MobilePartnerRoster } = await import("./mobile-partner-roster");
  const profile = original.saved[0]!;
  const shard = {
    source: { key: mobilePartnerRosterSourceKey(profile), profile, current: true }, status: "online",
    refreshing: false, display: [], displayTotal: 0,
    catalog: { partners: [{ partnerId: "original", displayName: "Original partner", canonicalSessionId: sessionIdForShare,
      lifecycle: "active", initializationState: "ready", updatedAt: 1 }] }
  };
  const roster = vi.spyOn(MobilePartnerRoster.prototype, "snapshot", "get")
    .mockReturnValue([shard] as unknown as typeof MobilePartnerRoster.prototype.snapshot);
  onTestFinished(() => { roster.mockRestore(); });
  incomingShareSnapshot = { ...incomingShareSnapshot, batch: { ...batch, boundProfileId: original.activeProfileId! } };
  await show(original);
  await press(message("incoming.partnerDraft"));
  let release!: () => void;
  select.mockImplementationOnce(async () => new Promise<void>(resolve => { release = resolve; }));
  await press("Original partner");
  expect(select).toHaveBeenCalledOnce();
  roster.mockReturnValue([{ ...shard, catalog: { partners: [
    { ...shard.catalog.partners[0], partnerId: "next", displayName: "Replacement partner" }
  ] } }] as unknown as typeof MobilePartnerRoster.prototype.snapshot);
  await show({ ...original, selectedId: sessionIdForShare });
  await act(async () => release());
  expect(button("Replacement partner").getAttribute("aria-selected")).toBe("false");
  expect(claimIncomingShare).not.toHaveBeenCalled();
});

it("rejects replaced share previews, missing owner epochs, ambiguous profiles and revoked devices before binding", async () => {
  const { a, batch, epoch, show, label } = prepareUnboundShare();
  await show(a);
  const original = nativePresses.get(button(label))!;
  const snapshot = incomingShareSnapshot;
  incomingShareSnapshot = { ...snapshot, batch: { ...batch } };
  await act(async () => original());
  expect(bindIncomingShare).not.toHaveBeenCalled();
  incomingShareSnapshot = snapshot;
  epoch.mockReturnValue(undefined);
  await show(a);
  expect(button(label).disabled).toBe(true);
  await act(async () => original());
  epoch.mockReturnValue("A/1");
  const profile = a.saved[0]!;
  const revoked = create(SnapshotSchema, { ...a.owner!, devices: [{ ...a.owner!.devices[0]!, revoked: true }] });
  const unknown: MobileState[] = [{ ...a, saved: [profile, profile] }, { ...a, saved: [{ ...profile, credentialState: "missing" }] },
    { ...a, owner: revoked }, { ...a, status: "offline" }];
  for (const next of unknown) {
    await show(next);
    expect(button(label).disabled).toBe(true);
    await act(async () => original());
  }
  expect(bindIncomingShare).not.toHaveBeenCalled();
  expect(claimIncomingShare).not.toHaveBeenCalled();
});

it("ignores queued discard presses after switching computers or replacing the preview of the same share", async () => {
  const { a, b, epoch, batch, show } = prepareUnboundShare();
  const label = message("common.discard");
  discardIncomingBatch.mockReset().mockResolvedValue(undefined);
  await show(a);
  const first = nativePresses.get(button(label))!;
  epoch.mockReturnValue("B/2");
  await show(b);
  await act(async () => first());
  epoch.mockReturnValue("A/3");
  await show(a);
  await act(async () => first());
  const unbound = nativePresses.get(button(label))!;
  incomingShareSnapshot = { supported: true, busy: false, batch: { ...batch, boundProfileId: "profile" } };
  await show(a);
  await act(async () => unbound());
  expect(discardIncomingBatch).not.toHaveBeenCalled();
  expect(onBack).not.toHaveBeenCalled();
  await press(label);
  expect(discardIncomingBatch).toHaveBeenCalledExactlyOnceWith("share");
});

it("discards only the selected share and leaves the chooser once the queue is empty", async () => {
  const { a, batch, show } = prepareUnboundShare();
  const label = message("common.discard");
  discardIncomingBatch.mockReset().mockImplementationOnce(async () => {
    incomingShareSnapshot = { supported: true, busy: false, batch: { ...batch, batchId: "next" } };
  }).mockImplementationOnce(async () => {
    incomingShareSnapshot = { supported: true, busy: false };
  });
  await show(a);
  await press(label);
  expect(discardIncomingBatch).toHaveBeenNthCalledWith(1, "share");
  expect(onBack).not.toHaveBeenCalled();
  await show(a);
  await press(label);
  expect(discardIncomingBatch).toHaveBeenNthCalledWith(2, "next");
  expect(onBack).toHaveBeenCalledOnce();
  expect(claimIncomingShare).not.toHaveBeenCalled();
  expect(createNewTask).not.toHaveBeenCalled();
  expect(sendTask).not.toHaveBeenCalled();
});

it("keeps local discard available for an invalid share but ignores its late completion on a different computer", async () => {
  const { a, b, epoch, batch, show } = prepareUnboundShare();
  incomingShareSnapshot = { supported: true, busy: false, batch: { ...batch, status: "invalid", invalidReason: "missing file" } };
  let finish!: () => void;
  discardIncomingBatch.mockReset().mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  epoch.mockReturnValue(undefined);
  await show({ ...a, status: "offline" });
  await press(message("incoming.discardInvalid"));
  expect(discardIncomingBatch).toHaveBeenCalledExactlyOnceWith("share");
  epoch.mockReturnValue("B/2");
  await show(b);
  incomingShareSnapshot = { supported: true, busy: false };
  await act(async () => finish());
  expect(onBack).not.toHaveBeenCalled();
  expect(host.textContent).not.toContain(message("incoming.discarded"));
});

it("ignores a queued item removal after switching back to the same profile or losing its verified device", async () => {
  const { a, b, epoch, batch, show } = prepareUnboundShare();
  incomingShareSnapshot = { supported: true, busy: false, batch: { ...batch, boundProfileId: "profile" } };
  removeIncomingItem.mockReset().mockResolvedValue(undefined);
  const label = "Remove shared item 1";
  await show(a);
  const first = button(label), pressA = nativePresses.get(first)!;
  epoch.mockReturnValue("B/2");
  await show(b);
  await act(async () => pressA());
  epoch.mockReturnValue("A/3");
  await show(a);
  expect(button(label)).not.toBe(first);
  await act(async () => pressA());
  const current = nativePresses.get(button(label))!;
  const revoked = create(SnapshotSchema, { ...a.owner!, devices: [{ ...a.owner!.devices[0]!, revoked: true }] });
  await show({ ...a, owner: revoked });
  expect(button(label).disabled).toBe(true);
  await act(async () => current());
  epoch.mockReturnValue(undefined);
  await show(a);
  expect(button(label).disabled).toBe(true);
  await act(async () => current());
  expect(removeIncomingItem).not.toHaveBeenCalled();
  epoch.mockReturnValue("A/4");
  await show(a);
  await press(label);
  expect(removeIncomingItem).toHaveBeenCalledExactlyOnceWith("share", "profile", "note");
  expect(claimIncomingShare).not.toHaveBeenCalled();
  expect(createNewTask).not.toHaveBeenCalled();
  expect(sendTask).not.toHaveBeenCalled();
});

it.each(["removed", "failed"] as const)("ignores a late last-item result after the original connection retires (%s)", async outcome => {
  const { a, epoch, batch, show } = prepareUnboundShare();
  incomingShareSnapshot = { supported: true, busy: false, batch: { ...batch, boundProfileId: "profile" } };
  let release!: () => void;
  removeIncomingItem.mockReset().mockImplementationOnce(async () => {
    await new Promise<void>(resolve => { release = resolve; });
    if (outcome === "failed") throw new Error("Old removal failed");
    incomingShareSnapshot = { supported: true, busy: false };
  });
  await show(a);
  await press("Remove shared item 1");
  expect(removeIncomingItem).toHaveBeenCalledOnce();
  epoch.mockReturnValue("A/2");
  await show(a);
  await act(async () => release());
  expect(onBack).not.toHaveBeenCalled();
  expect(host.textContent).not.toContain(message("incoming.actionFailed"));
  expect(claimIncomingShare).not.toHaveBeenCalled();
});

it("removes individual bound shares before target selection and leaves the chooser only after the last item", async () => {
  const { a, show: showOwner } = prepareUnboundShare();
  const identity = { profileId: "profile" };
  newTaskDrafts.save(identity, { targetId: "", name: "Phone title", input: plainTextMobileComposerDraft("Keep my input") });
  await newTaskDrafts.flush(identity);
  const draft = newTaskDrafts.readSync(identity);
  const share: MobileIncomingShareReadyBatch = { status: "ready", batchId: "share", orderKey: "1", createdAtUnixMs: 1,
    overflowCount: 0, items: [
      { state: "ready", kind: "file", itemId: "photo", ordinal: 0, uri: "file:///image.png", fileName: "image.png",
        mediaType: "image/png", byteSize: 4, sha256Hex: "a".repeat(64) },
      { state: "ready", kind: "text", itemId: "note", ordinal: 1, text: "Review this", byteSize: 11, sha256Hex: "b".repeat(64) }
    ] };
  const show = async (batch: MobileIncomingShareReadyBatch) => {
    incomingShareSnapshot = { supported: true, busy: false, batch };
    await showOwner(a);
  };
  const bound = { ...share, boundProfileId: identity.profileId };
  const remaining = { ...bound, items: share.items.slice(1) };
  removeIncomingItem.mockReset().mockImplementationOnce(async () => {
    incomingShareSnapshot = { supported: true, busy: false, batch: remaining };
  }).mockImplementationOnce(async () => {
    incomingShareSnapshot = { supported: true, busy: false };
  });
  await show(share);
  expect(host.textContent).not.toContain("Review this");
  await show({ ...bound, claim: { claimId: "claim", destinationKind: "new_task", targetId: "project",
    surfaceOwnerKey: "owner", policyKey: "policy", acceptedItemIds: [], acceptedItemProofs: [] } });
  expect(host.querySelector('button[aria-label^="Remove shared item"]')).toBeNull();
  await show(bound);
  expect(host.textContent).toContain("Review this");
  await press("Remove shared item 1");
  expect(removeIncomingItem).toHaveBeenNthCalledWith(1, "share", "profile", "photo");
  expect(onBack).not.toHaveBeenCalled();
  await show(remaining);
  expect(host.textContent).not.toContain("image.png");
  await press("Remove shared item 2");
  expect(removeIncomingItem).toHaveBeenNthCalledWith(2, "share", "profile", "note");
  expect(onBack).toHaveBeenCalledOnce();
  expect(newTaskDrafts.readSync(identity)).toEqual(draft);
  expect(createNewTask).not.toHaveBeenCalled();
  expect(sendTask).not.toHaveBeenCalled();
});

it("offers a status check but no generic discard for an unconfirmed task creation", async () => {
  state = { ...state, pending: [{ kind: "create", operationId: "original-create", state: "unknown", connectionId: homeConnectionId }] };
  await act(async () => root.render(createElement(NewTaskScreen, { colors, state, locale: "en", onBack,
    onCreated: onNew, onImportedExistingTask() {}, showIncomingShareEmpty: false })));
  expect(host.textContent).toContain("original-create");
  expect(host.textContent).not.toContain(message("receipt.verify"));
  await press(message("receipt.check"));
  expect(reconcile).toHaveBeenCalledOnce();
  expect(dismissUnconfirmed).not.toHaveBeenCalled();
  expect(createNewTask).not.toHaveBeenCalled();
});

it("queues the offline first message from the paired Home and opens a fresh form after the durable handoff", async () => {
  const identity = { profileId: "profile" };
  const input = plainTextMobileComposerDraft("Queued from the editor");
  newTaskDrafts.save(identity, { targetId: "project", name: "Original task", input });
  await newTaskDrafts.flush(identity);
  const backend = create(BackendDescriptorSchema, { backendId: "backend", capabilities: {
    capabilities: [{ name: capabilityNames.inputText, support: CapabilitySupport.SUPPORTED }]
  } });
  state = { ...state, status: "offline", owner: create(SnapshotSchema, { ...state.owner!,
    backends: [backend], targets: state.owner!.targets.map(target => ({ ...target, state: TargetState.ACTIVE })) }) };
  await render({ state, host: "home", runNavigation: undefined });
  expect(button("New").disabled).toBe(true);

  canQueueOfflineNewTask.mockImplementation(target => target === "project");
  onTestFinished(() => { canQueueOfflineNewTask.mockImplementation(() => false); });
  await render({ state });
  expect(button("New").disabled).toBe(false);
  await press("New");
  expect(onNew).toHaveBeenCalledOnce();

  createNewTask.mockImplementationOnce(async () => {
    await newTaskDrafts.clear(identity);
    return { queued: true, created: false, sent: false, definitive: true };
  });
  const onCreated = vi.fn();
  await act(async () => root.render(createElement(NewTaskScreen, { colors, state, locale: "en", onBack,
    onCreated, onImportedExistingTask() {}, showIncomingShareEmpty: false })));
  const action = message("newTask.queueOffline");
  expect(button(action).disabled).toBe(false);
  await press(action);
  expect(createNewTask.mock.calls[0]?.slice(0, 3)).toEqual(["project", "Original task", input]);
  expect(newTaskDrafts.readSync(identity)).toBeNull();
  expect(button(action).disabled).toBe(true);
  expect(onCreated).not.toHaveBeenCalled();
});

it("browses and imports a Pi snapshot independently of the first-message form", async () => {
  const { NativeSessionCandidateSchema, NativeSessionCandidateState } = await import("@joko/contracts");
  const row = create(NativeSessionCandidateSchema, { nativeReference: "opaque", name: "Earlier work",
    externalHistory: true, state: NativeSessionCandidateState.READY });
  const list = vi.fn(async () => [row]), open = vi.fn(async () => "existing-task");
  newTaskNativeSessionBrowser.mockReturnValue({ ownerKey: "profile/project", canAttach: true, list, open });
  onTestFinished(() => { newTaskNativeSessionBrowser.mockReset(); });
  state = { ...state, owner: create(SnapshotSchema, { ...state.owner!,
    backends: [create(BackendDescriptorSchema, { backendId: "backend", capabilities: { capabilities: [
      create(CapabilitySchema, { name: capabilityNames.inputText, support: CapabilitySupport.SUPPORTED })] } })],
    targets: state.owner!.targets.map(target => create(TargetSchema, { ...target, state: TargetState.ACTIVE })) }) };
  const identity = { profileId: "profile" };
  newTaskDrafts.save(identity, { targetId: "project", name: "Draft", input: plainTextMobileComposerDraft("Keep this") });
  await newTaskDrafts.flush(identity);
  const draft = newTaskDrafts.readSync(identity);
  await act(async () => root.render(createElement(NewTaskScreen, { colors, state, locale: "en", onBack,
    onCreated: onNew, onImportedExistingTask() {}, showIncomingShareEmpty: false })));
  expect(list).not.toHaveBeenCalled();
  await press("Browse native sessions");
  expect(open).not.toHaveBeenCalled();
  await press("Import file snapshot · Earlier work");
  expect(open).toHaveBeenCalledWith(row, expect.anything());
  expect(onNew).toHaveBeenCalledTimes(1);
  expect(createNewTask).not.toHaveBeenCalled();
  expect(newTaskDrafts.readSync(identity)).toEqual(draft);
});

it("keeps a different source's new-task Worker form out of the phone screen and the create request", async () => {
  state = { ...state, node: { serverId: "node", displayName: "Node", version: "1", apiVersion: "v1", health: 1, pairingEnabled: true },
    owner: create(SnapshotSchema, { ...state.owner!, backends: [create(BackendDescriptorSchema, { backendId: "backend", capabilities: { capabilities: [
      create(CapabilitySchema, { name: capabilityNames.inputText, support: CapabilitySupport.SUPPORTED })] } })],
      targets: state.owner!.targets.map(target => create(TargetSchema, { ...target, state: TargetState.ACTIVE })) }) };
  const form = { targetId: "project", role: "private reviewer", initialTask: "Private Worker assignment", permissionMode: PermissionMode.ASK, sourceScope: "original" };
  const identity = { profileId: "profile" };
  newTaskDrafts.save(identity, { targetId: "project", name: "Review", input: plainTextMobileComposerDraft("Lead input"), collaboration: form });
  await newTaskDrafts.flush(identity);
  const screen = () => createElement(NewTaskScreen, { colors, state, locale: "en", onBack, onCreated: onNew, onImportedExistingTask() {}, showIncomingShareEmpty: false });
  projectNewTaskWorker.mockReset();
  await act(async () => root.render(screen()));
  expect(host.textContent).not.toContain("Collaboration configured"); expect(host.textContent).not.toContain(form.initialTask);
  await press(message("newTask.createAndSend"));
  expect(createNewTask).not.toHaveBeenCalled(); expect(newTaskDrafts.readSync(identity)?.collaboration).toEqual(form);
  projectNewTaskWorker.mockImplementation(value => value);
  try {
    await act(async () => root.render(screen()));
    expect(button("Collaboration configured")).toBeDefined();
    await press(message("newTask.createAndSend"));
    await vi.waitFor(() => expect(createNewTask).toHaveBeenCalledOnce());
    expect(createNewTask.mock.calls[0]?.[4]).toEqual(form);
  } finally { projectNewTaskWorker.mockReset(); }
});

it.each([
  ["on-demand", true, true, undefined, "on-demand"], ["main", true, true, undefined, "main"],
  ["immediate", true, true, undefined, "immediate"], ["on-demand", true, false, undefined, "on-demand"],
  ["immediate", true, false, undefined, "immediate"], ["on-demand", true, false, "main", "main"],
  ["on-demand", false, true, undefined, "immediate"], ["on-demand", true, true, "main", "main"],
  ["main", true, true, "on-demand", "on-demand"],
  ["on-demand", true, false, undefined, "immediate", "/inspect"],
  ["main", true, false, "on-demand", "on-demand", "/inspect"]
] as const)("inherits the original computer checkout default %s (capable %s, root %s, local %s → %s)", async (mode, capable, atRepositoryRoot, local, expected, text: string = "Keep my input") => {
  prepareWorktreeProject();
  const identity = { profileId: "profile" };
  newTaskDrafts.save(identity, { targetId: "project", name: "Review", input: plainTextMobileComposerDraft(text) });
  await newTaskDrafts.flush(identity);
  const proof = vi.spyOn(client, "loadNewTaskWorktree").mockImplementation(async targetId => ({
    targetId, eligibility: "eligible", sources: [], canRefreshRemote: false, onDemandAvailable: capable,
    repositoryRoot: "/project", checkoutDefault: { mode, atRepositoryRoot, sequence: mode === "on-demand" ? 0n : 3n,
      projectBinding: "a".repeat(64), revision: "b".repeat(64) }
  }));
  onTestFinished(() => proof.mockRestore());
  readWorktreeMode.mockClear();
  saveWorktreeMode.mockClear();
  await act(async () => root.render(createElement(NewTaskScreen, { colors, state, locale: "en", onBack, onCreated: onNew,
    onImportedExistingTask() {}, showIncomingShareEmpty: false })));
  expect(readWorktreeMode).not.toHaveBeenCalled();
  expect(newTaskDrafts.readSync(identity)?.worktree).toBeUndefined();
  readWorktreeMode.mockResolvedValueOnce(local);
  await press(mobileMessage("en", "newTask.projectAccessibility", { name: "Another project" }));
  expect(readWorktreeMode).toHaveBeenCalledExactlyOnceWith("project-other", "/project");
  const saved = newTaskDrafts.readSync(identity);
  expect(saved?.targetId).toBe("project-other");
  expect(saved?.input.text).toBe(text);
  if (text.startsWith("/") && local === "on-demand") expect(button(message("newTask.createAndSend")).disabled).toBe(true);
  expect(saved?.worktree).toEqual(expected === "main" ? undefined :
    { refreshRemote: false, ...(expected === "on-demand" && { onDemand: true }) });
  expect(saveWorktreeMode).not.toHaveBeenCalled();
  expect(createNewTask).not.toHaveBeenCalled();
});

it.each([true, false])("keeps the original checkout default and branch explanations on a reading surface over wallpaper (dark %s)", async dark => {
  prepareWorktreeProject();
  const surface = dark ? "#24292DF4" : "#FFFFFFF4";
  const themed = { ...colors, dark, canvas: "transparent", surface,
    wallpaper: { raisedSurface: "raised", raisedBackground: "panel", raisedBrand: "brand" } };
  const render = (theme: typeof colors) => act(async () => root.render(createElement(NewTaskScreen, {
    colors: theme, state, locale: "en", onBack, onCreated: onNew, onImportedExistingTask() {}, showIncomingShareEmpty: false
  })));
  const form = () => host.querySelector<HTMLElement>('[data-testid="newTask.form"]')!;
  await render(themed);
  expect(JSON.parse(form().dataset.nativeStyle ?? "{}")).toMatchObject({ backgroundColor: surface });
  await render(colors);
  expect(form().dataset.nativeStyle).toBeUndefined();
});

function prepareWorktreeProject() {
  state = { ...state, node: { serverId: "node", displayName: "Node", version: "1", apiVersion: "v1", health: 1, pairingEnabled: true },
    owner: create(SnapshotSchema, { ...state.owner!,
    backends: [create(BackendDescriptorSchema, { backendId: "backend", capabilities: { capabilities: [create(CapabilitySchema,
      { name: capabilityNames.inputText, support: CapabilitySupport.SUPPORTED })] } })],
    targets: [...state.owner!.targets.map(target => create(TargetSchema, { ...target, state: TargetState.ACTIVE })),
      create(TargetSchema, { targetId: "project-other", backendId: "backend", displayName: "Another project", state: TargetState.ACTIVE })] }) };
}

it.each([
  ["branch", "Default source"], ["refresh", "Refresh remote before run"], ["on-demand", "Check out immediately"],
  ["profile", "Full checkout"], ["project", "Isolated Worktree"]
] as const)("blocks a retained Worktree online after loss of %s until explicit repair", async (loss, repair) => {
  prepareWorktreeProject();
  const identity = { profileId: "profile" };
  const worktree = { refreshRemote: loss === "refresh", ...(loss === "branch" && { sourceRef: "refs/heads/gone" }),
    ...(loss === "profile" && { sparseProfile: { id: "gone", revision: "a".repeat(64) } }),
    ...(loss === "on-demand" && { onDemand: true as const }) };
  newTaskDrafts.save(identity, { targetId: "project", name: "", input: plainTextMobileComposerDraft("Inspect"), worktree });
  await newTaskDrafts.flush(identity);
  const proof = vi.spyOn(client, "loadNewTaskWorktree").mockResolvedValue({
    targetId: "project", eligibility: loss === "project" ? "unavailable" : "eligible", sources: [], canRefreshRemote: false });
  onTestFinished(() => proof.mockRestore());
  const form = () => createElement(NewTaskScreen, { colors, state, locale: "en", onBack, onCreated: onNew,
    onImportedExistingTask() {}, showIncomingShareEmpty: false });
  await act(async () => root.render(form()));
  const send = message("newTask.createAndSend"), goal = message("objective.new");
  expect(button(send).disabled).toBe(true);
  expect(button(goal).disabled).toBe(true);
  await press(send);
  expect(createNewTask).not.toHaveBeenCalled();
  expect(newTaskDrafts.readSync(identity)?.worktree).toEqual(worktree);
  if (loss === "project") {
    canQueueOfflineNewTask.mockImplementation(target => target === "project");
    onTestFinished(() => { canQueueOfflineNewTask.mockImplementation(() => false); });
    state = { ...state, status: "offline" };
    await act(async () => root.render(form()));
    expect(button(message("newTask.queueOffline")).disabled).toBe(false);
    expect(newTaskDrafts.readSync(identity)?.worktree).toEqual(worktree);
    state = { ...state, status: "connected" };
    canQueueOfflineNewTask.mockImplementation(() => false);
    await act(async () => root.render(form()));
  }
  await press(repair);
  expect(button(send).disabled).toBe(false);
  expect(button(goal).disabled).toBe(false);
  expect(createNewTask).not.toHaveBeenCalled();
});

it("keeps the original new-task group options in view through a same-project favorite refresh", async () => {
  prepareWorktreeProject();
  newTaskDrafts.save({ profileId: "profile" }, { targetId: "project", name: "Review", input: plainTextMobileComposerDraft("Read this") });
  await newTaskDrafts.flush({ profileId: "profile" });
  const save = vi.fn(async () => true);
  let saved = false;
  taskModelGroupTransport.mockImplementation(targetId => targetId === "project" && state.status === "connected" ? {
    ownerKey: saved ? "second" : "first", list: async () => ({ revision: "12", groups: [{ id: "writers", name: "Writers" }] }),
    favorites: { ids: saved ? ["writers"] : [], revision: saved ? 2n : 1n, save }, preview: async () => undefined
  } : undefined);
  const show = async () => act(async () => root.render(createElement(NewTaskScreen, {
    colors, state, locale: "en", onBack, onCreated: onNew, onImportedExistingTask() {}, showIncomingShareEmpty: false
  })));
  await show();
  const label = message("models.group") + " · " + message("models.exact");
  await press(label);
  await press(message("controls.addFavorite") + " · Writers");
  expect(save).toHaveBeenCalledExactlyOnceWith({ groupId: "writers", revision: "12" }, true);
  state = { ...state, status: "connecting" };
  await show();
  expect(host.textContent).not.toContain("Writers");
  saved = true;
  state = { ...state, status: "connected" };
  await show();
  expect(button(label)).toBeTruthy();
  expect(button(message("models.exact"))).toBeTruthy();
  expect(button(message("controls.removeFavorite") + " · Writers")).toBeTruthy();
  expect(save).toHaveBeenCalledTimes(1);
});

it.each([false, true])("restores and submits the Worktree branch with a selected model group (%s) and clears project choices on change", async withGroup => {
  const consoleError = vi.spyOn(console, "error");
  onTestFinished(() => consoleError.mockRestore());
  prepareWorktreeProject();
  if (withGroup) taskModelGroupTransport.mockImplementation(targetId => targetId === "project" ? {
    ownerKey: "node/project", list: async () => ({ revision: "12", groups: [{ id: "writers", name: "Writers" }] }),
    preview: async () => undefined
  } : undefined);
  newTaskDrafts.save({ profileId: "profile" }, { targetId: "project", name: "Review",
    input: plainTextMobileComposerDraft("Inspect this branch") });
  await newTaskDrafts.flush({ profileId: "profile" });
  const form = () => createElement(NewTaskScreen, { colors, state, locale: "en", onBack, onCreated: onNew,
    onImportedExistingTask() {}, showIncomingShareEmpty: false });
  await act(async () => root.render(form()));
  if (withGroup) {
    await press(message("models.group") + " · " + message("models.exact"));
    await press("Writers");
  }
  readWorktreeMode.mockClear();
  saveWorktreeMode.mockClear();
  await press("Isolated Worktree"); await press("review");
  expect(saveWorktreeMode).toHaveBeenCalledExactlyOnceWith("project", "immediate", "/project");
  await newTaskDrafts.flush({ profileId: "profile" });
  await act(async () => root.unmount()); root = createRoot(host);
  await act(async () => root.render(form()));
  expect(button("Isolated Worktree").getAttribute("aria-checked")).toBe("true");
  expect(button("review").getAttribute("aria-checked")).toBe("true");
  expect(readWorktreeMode).not.toHaveBeenCalled();
  if (withGroup) expect(button(message("models.group") + " · Writers")).toBeDefined();
  await press(message("newTask.createAndSend"));
  await act(async () => { await vi.waitFor(() => expect(createNewTask).toHaveBeenCalledOnce()); });
  expect(createNewTask).toHaveBeenCalledWith("project", "Review", plainTextMobileComposerDraft("Inspect this branch"),
    undefined, undefined, expect.objectContaining({ optimisticConversation: true }),
    { refreshRemote: false, sourceRef: "refs/heads/review" },
    ...(withGroup ? [{ groupId: "writers", revision: "12", targetId: "project", serverId: "node" }] : []));
  await press(mobileMessage("en", "newTask.projectAccessibility", { name: "Another project" }));
  expect(button("Isolated Worktree").getAttribute("aria-checked")).toBe("false");
  expect(newTaskDrafts.readSync({ profileId: "profile" })).toMatchObject({ targetId: "project-other" });
  expect(newTaskDrafts.readSync({ profileId: "profile" })?.worktree).toBeUndefined();
  expect(readWorktreeMode).toHaveBeenCalledWith("project-other", "/project");
  readWorktreeMode.mockResolvedValueOnce("on-demand");
  await press(mobileMessage("en", "newTask.projectAccessibility", { name: state.owner!.targets.find(target => target.targetId === "project")!.displayName }));
  expect(newTaskDrafts.readSync({ profileId: "profile" })?.worktree).toEqual({ refreshRemote: false, onDemand: true });
  expect(button("Check out on demand").getAttribute("aria-checked")).toBe("true");
  expect(host.textContent).toContain("unavailable");
  await press("Check out immediately");
  expect(saveWorktreeMode).toHaveBeenLastCalledWith("project", "immediate", "/project");
  await press("Isolated Worktree");
  expect(saveWorktreeMode).toHaveBeenLastCalledWith("project", "main", "/project");
  let acknowledge!: (value: string) => void;
  readWorktreeMode.mockImplementationOnce(() => new Promise(resolve => { acknowledge = resolve; }));
  await press(mobileMessage("en", "newTask.projectAccessibility", { name: "Another project" }));
  expect(button(message("newTask.createAndSend")).disabled).toBe(true);
  await press(mobileMessage("en", "newTask.projectAccessibility", { name: state.owner!.targets.find(target => target.targetId === "project")!.displayName }));
  await act(async () => acknowledge("on-demand"));
  expect(newTaskDrafts.readSync({ profileId: "profile" })?.targetId).toBe("project");
  expect(newTaskDrafts.readSync({ profileId: "profile" })?.worktree).toBeUndefined();
  expect(createNewTask).toHaveBeenCalledOnce();
  expect(newTaskDrafts.readSync({ profileId: "profile" })?.taskModelGroup).toBeUndefined();
  expect(consoleError.mock.calls.some(([message]) => String(message).includes("Cannot update a component"))).toBe(false);
});

async function renderTask(patch: Partial<TaskProps> = {}): Promise<void> {
  taskProps = { colors, state, locale: "en", onBack, onHome: onMenu, onNew, onFiles() {}, onOpenPartnerThread() {},
    onRemoteDesktop() {}, focusComposer: false, onComposerFocused() {}, onOpenDerivationOrigin: async () => false,
    homeNavigation: { viewState, onViewStateChange: next => { viewState = next; void renderTask(); },
      incomingShare: { supported: false, busy: false }, menuButtonRef: { current: null }, searchFocusRequest: 0,
      onSearchFocus, onMenu, onOpenShare, onNavigated,
      registerNavigation: port => { taskNavigationPort = port; return () => { if (taskNavigationPort === port) taskNavigationPort = undefined; }; } },
    ...patch };
  await act(async () => root.render(createElement(TaskScreen, taskProps)));
}
async function closeTaskDrawer(): Promise<void> { await act(async () => finishDrawerClose?.()); }

describe("actual Home navigation hosts", () => {
  it("keeps the original task Back button while its command owner is refreshed and saves its own draft on one press", async () => {
    await renderTask();
    const back = button("Task back");
    const previous = headerProps.commandOwner;
    headerSourceEpoch += 1;
    await renderTask();
    expect(headerProps.commandOwner).not.toBe(previous);
    expect(button("Task back")).toBe(back);
    expect(onBack).not.toHaveBeenCalled();
    await act(async () => back.click());
    expect(draftFlush).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "current" }));
    expect(onBack).toHaveBeenCalledOnce();
    expect(select).not.toHaveBeenCalled();
  });

  it("locks Back and quick switching during a draft write and unlocks the original task after a failed save", async () => {
    dimensions = { ...dimensions, width: 650 };
    await renderTask();
    const original = button("Task back");
    let fail!: (error: Error) => void;
    draftFlush.mockImplementationOnce(() => new Promise<void>((_, reject) => { fail = reject; }));
    await press("Task back");
    expect(headerProps.navigationBusy).toBe(true);
    await act(async () => { headerProps.onNavigate(); headerProps.quickSwitch!.onOpen(); });
    expect(draftFlush).toHaveBeenCalledExactlyOnceWith({ profileId: "profile", sessionId: "current" });
    expect(host.querySelector('[data-testid="drawer-fixture"]')).toBeNull();
    await act(async () => fail(new Error("Draft storage failed")));
    expect(host.textContent).toContain("Draft storage failed");
    expect(onBack).not.toHaveBeenCalled();
    expect(headerProps.navigationBusy).toBe(false);
    expect(blurTaskComposer).not.toHaveBeenCalled();
    expect(dismissKeyboard).not.toHaveBeenCalled();
    expect(button("Task back")).toBe(original);
    await act(async () => original.click());
    expect(draftFlush).toHaveBeenCalledTimes(2);
    expect(draftFlush).toHaveBeenLastCalledWith({ profileId: "profile", sessionId: "current" });
    expect(blurTaskComposer).toHaveBeenCalledOnce();
    expect(dismissKeyboard).toHaveBeenCalledOnce();
    expect(blurTaskComposer).toHaveBeenCalledBefore(onBack);
    expect(dismissKeyboard).toHaveBeenCalledBefore(onBack);
    expect(onBack).toHaveBeenCalledOnce();
    expect(select).not.toHaveBeenCalled();
  });

  it.each(["refresh", "new task", "other profile", "other target", "membership", "revoked"] as const)(
    "revalidates task Back during draft flush after a reply (%s)", async change => {
      await renderTask();
      let release!: () => void;
      draftFlush.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
      await press("Task back");
      expect(draftFlush).toHaveBeenCalledExactlyOnceWith({ profileId: "profile", sessionId: "current" });
      expect(onBack).not.toHaveBeenCalled();
      const original = state.detail!;
      const sessions = original.sessions.map(item => item.sessionId !== "current" ? item : create(SessionSchema, {
        ...item, nativeBinding: create(NativeSessionBindingSchema, { runtimeGeneration: 7n }),
        ...(change === "other target" && { targetId: "elsewhere" })
      }));
      state = { ...state, detail: create(SnapshotSchema, { ...original, sessions }),
        ...(change === "new task" && { selectedId: "other" }),
        ...(change === "other profile" && { activeProfileId: "other" }),
        ...(change === "membership" && { taskSource: { kind: "joined" } as MobileState["taskSource"] }),
        ...(change === "revoked" && { status: "revoked" as const }) };
      await renderTask();
      await act(async () => release());
      expect(blurTaskComposer).toHaveBeenCalledTimes(change === "refresh" ? 1 : 0);
      expect(dismissKeyboard).toHaveBeenCalledTimes(change === "refresh" ? 1 : 0);
      expect(onBack).toHaveBeenCalledTimes(change === "refresh" ? 1 : 0);
      expect(select).not.toHaveBeenCalled();
    });

  it("retires the selected task navigation when the same session changes its sharing host or membership", async () => {
    const { JoinedTaskShareSchema } = await import("@joko/contracts");
    await renderTask();
    const composer = host.querySelector('[data-testid="task-composer"]');
    let previous = button("Task back");
    for (const [homeServerId, joinId] of [["home", "first"], ["home", "next"], ["other", "next"]] as const) {
      state = { ...state, taskSource: { kind: "joined", homeProfileId: "profile", homeServerId, homeOrigin: "https://home.invalid",
        joined: create(JoinedTaskShareSchema, { joinId, status: "active" }) } };
      await renderTask();
      expect(button("Task back")).not.toBe(previous);
      expect(previous.isConnected).toBe(false);
      expect(host.querySelector('[data-testid="task-composer"]')).toBe(composer);
      previous = button("Task back");
    }
    expect(onBack).not.toHaveBeenCalled();
  });

  it("resumes a paired task after a short disconnect without applying the retired observer's reply", async () => {
    const { ComposerDraftStateSchema, PairedComposerDraftSchema, pairedDraftBytes } = await import("@joko/contracts");
    const { createHash } = await import("node:crypto");
    const identity = { profileId: "paired-task-profile", sessionId: "current" };
    const remote = (revision: bigint, text: string) => {
      const draft = create(PairedComposerDraftSchema, { spans: [{ value: { case: "text", value: text } }] });
      return create(ComposerDraftStateSchema, { revision, draft,
        digest: createHash("sha256").update(pairedDraftBytes(identity.sessionId, draft)).digest("hex") });
    };
    const first = remote(1n, "First"), second = remote(2n, "Second");
    let reply!: (value: typeof first) => void;
    const pending = new Promise<typeof first>(resolve => { reply = resolve; });
    const write = vi.fn();
    openPairedDraft.mockReturnValueOnce({ read: async full => full ? pending : first, write, writePatch: vi.fn() })
      .mockReturnValue({ read: async () => second, write, writePatch: vi.fn() });
    onTestFinished(() => { openPairedDraft.mockReset(); });
    const snapshot = create(SnapshotSchema, { ...state.owner!, sessions: state.owner!.sessions.map(item =>
      item.sessionId === identity.sessionId ? create(SessionSchema, { ...item, composerDraftSync: true }) : item) });
    state = { ...state, activeProfileId: identity.profileId, owner: snapshot, detail: snapshot };
    await renderTask();
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(openPairedDraft).toHaveBeenCalledOnce();
    state = { ...state, status: "offline" };
    await renderTask();
    state = { ...state, status: "connected" };
    headerSourceEpoch++;
    await renderTask();
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    await act(async () => { reply(first); await vi.advanceTimersByTimeAsync(1); });
    expect(composerProps.draft.text).toBe("Second");
    expect((await drafts.readDurable(identity))?.text).toBe("Second");
    expect(await drafts.pairedDraftCheckpoint(identity)).toEqual({ revision: "2", digest: second.digest });
    expect(write).not.toHaveBeenCalled();
  });

  it("retires a completed rich answer binding when its original writable task surface closes", async () => {
    const completion = create(EventSchema, { eventId: "rich-completed", identity: { sessionId: "current", runId: "run", backendId: "backend" },
      cursor: { generation: 1n, sequence: 5n }, payload: { kind: { case: "messageCompleted", value: { messageId: "rich-answer",
        role: MessageRole.ASSISTANT, blocks: [{ content: { case: "text", value: richAnswerText } }] } } } });
    state = { ...state, detail: create(SnapshotSchema, { ...state.detail!, timeline: [completion] }) };
    let settle!: (role: "ordinary" | "worker") => void;
    pendingHeaderRole = new Promise(done => { settle = done; });
    await renderTask();
    expect(host.textContent).toContain("Continue this task");
    expect(richAnswerBinding).toBeUndefined();
    await act(async () => settle("worker"));
    expect(richAnswerBinding).toBeUndefined();

    pendingHeaderRole = undefined; headerSourceEpoch++;
    await renderTask();
    const original = richAnswerBinding!;
    expect(await original("Continue this task", "answer:go")).toBe(true);
    const isViewCurrent = sendRichAnswer.mock.calls[0]![3]!;
    expect(isViewCurrent()).toBe(true);
    state = { ...state, window: [completion] };
    await renderTask();
    expect(richAnswerBinding).toBeUndefined();
    expect(isViewCurrent()).toBe(false);
    state = { ...state, window: undefined };
    await renderTask();
    const restored = richAnswerBinding!;
    expect(await original("Continue this task", "answer:go")).toBe(false);
    learningPartner = { ...profilePartner, canonicalSessionId: "current", homeTargetId: "dialogue", lifecycle: "paused" };
    await renderTask();
    expect(await restored("Continue this task", "answer:go")).toBe(false);
    expect(sendRichAnswer).toHaveBeenCalledOnce();
  });
  it.each(["declined", "thrown"] as const)(
    "saves hold-to-talk text before a %s send and restores only the original task on cold reopen", async failure => {
      platformOS = "ios";
      const identity = { profileId: "hold-" + failure, sessionId: "current" };
      state = { ...state, activeProfileId: identity.profileId };
      await renderTask();
      const { holdToTalk, ownerKey, locale, theme, onError } = composerProps;
      expect(holdToTalk?.enabled).toBe(true);
      expect(composerProps.draft.text).toBe("");
      const recognized = plainTextMobileComposerDraft("Meet at 5, not 9.");
      let beforeSend: ReturnType<typeof drafts.readSync> = null;
      sendTask.mockImplementationOnce(async () => {
        beforeSend = drafts.readSync(identity);
        if (failure === "thrown") throw new Error("Send unavailable");
        return false;
      });
      await act(async () => settleMobileHoldToTalk({ kind: "send", text: "  Meet at 5, not 9.  " },
        { ...holdToTalk!, ownerKey, locale, theme, onError, onAvailabilityChange() {} }, true));
      expect(beforeSend).toEqual(recognized);
      expect(sendTask.mock.calls[0]?.[0]).toEqual(recognized);
      expect(composerProps.draft).toEqual(recognized);

      // Leave before the save debounce. Reopen with only the storage driver, not the live draft cache.
      await act(async () => root.unmount());
      root = createRoot(host);
      mountedDrafts = new MobileComposerDraftStore(drafts.driver);
      expect(mountedDrafts.readSync(identity)).toBeNull();
      await renderTask();
      expect(mountedDrafts.readSync(identity)).toEqual(recognized);
      expect(host.querySelector('[data-testid="task-composer"]')?.textContent).toBe(recognized.text);
      expect(await mountedDrafts.read({ ...identity, sessionId: "other" })).toBeNull();
      expect((await mountedDrafts.read({ ...identity, profileId: "profile" }))?.text).toBe("Retained composer");
      expect(sendTask).toHaveBeenCalledOnce();
    }
  );
  it("binds handheld voice only to a confirmed ordinary task in the active surface", async () => {
    await renderTask();
    expect(voiceOptions.handheld).toBe(true);
    await renderTask({ voiceSurfaceActive: false });
    expect(voiceOptions).toMatchObject({ handheld: false, enabled: false });
    state = { ...state, taskSource: { kind: "joined" } as MobileState["taskSource"] };
    await renderTask();
    expect(voiceOptions.handheld).toBe(false);
    state = { ...state, taskSource: undefined };
    learningPartner = { ...profilePartner, canonicalSessionId: "current", homeTargetId: "dialogue" };
    await renderTask();
    expect(voiceOptions.handheld).toBe(false);
    learningPartner = undefined;
    let resolve!: (role: "ordinary" | "worker") => void;
    pendingHeaderRole = new Promise(done => { resolve = done; });
    headerSourceEpoch++;
    await renderTask();
    expect(voiceOptions.handheld).toBe(false);
    await act(async () => resolve("worker"));
    expect(voiceOptions).toMatchObject({ handheld: false, enabled: false });
  });

  it("keeps the handheld key out of the existing-task share destination", async () => {
    const renderNewTask = (voiceSurfaceActive = true) => act(async () => root.render(createElement(NewTaskScreen, {
      colors, state, locale: "en", onBack, onCreated: onNew, onImportedExistingTask() {}, showIncomingShareEmpty: false, voiceSurfaceActive
    })));
    await renderNewTask();
    expect(voiceOptions.handheld).toBe(true);
    incomingShareSnapshot = { supported: true, busy: false, batch: { status: "ready", batchId: "share", orderKey: "1", createdAtUnixMs: 1, overflowCount: 0, items: [],
      claim: { claimId: "claim", destinationKind: "existing_task", sessionId: "current", targetId: "project", surfaceOwnerKey: "owner", policyKey: "policy", acceptedItemIds: [], acceptedItemProofs: [] } } };
    await renderNewTask();
    expect(voiceOptions.handheld).toBe(false);
    incomingShareSnapshot = { supported: true, busy: false };
    await renderNewTask(false);
    expect(voiceOptions).toMatchObject({ handheld: false, enabled: false });
  });

  it("keeps a remote Worker's original computer in the task and shows its released history only in all-status search", async () => {
    const owner = state.owner!;
    const withOrigin = (released: boolean, archived = false) => create(SnapshotSchema, { ...owner, sessions: owner.sessions.map(session =>
      session.sessionId === "other" ? create(SessionSchema, { ...session, archived, collaborationWorker: true,
        pairedWorkerOrigin: create(SessionPairedWorkerOriginSchema, {
          source: { deviceName: "Lead laptop", leadTitle: "Design" }, released }) }) : session) });
    const running = withOrigin(false);
    const ended = withOrigin(true);
    const absent = () => expect(host.querySelector('button[aria-label="Open task Beta"]')).toBeNull();
    await render({ state: { ...state, owner: running } });
    absent();
    const search = { statusFilter: "all" as const, search: "Beta" };
    await render({ viewState: search });
    absent();
    await render({ state: { ...state, owner: ended }, viewState });
    absent();
    for (const statusFilter of ["active", "archived"] as const) {
      await render({ viewState: { ...search, statusFilter } });
      absent();
    }
    await render({ viewState: search });
    expect(button("Open task Beta").textContent).toContain("Collaboration ended · Lead laptop");
    await render({ state: { ...state, owner: running } });
    absent();
    await render({ state: { ...state, owner: withOrigin(true, true) }, viewState: { ...search, statusFilter: "archived" } });
    expect(button("Open task Beta").textContent).toContain("Collaboration ended · Lead laptop");
    await press(mobileMessage("en", "home.optionsFor", { name: "Beta" }));
    expect(button(message("common.restore")).disabled).toBe(true);
    await press(message("common.restore"));
    expect(setSessionArchived).not.toHaveBeenCalled();

    const show = (detail: typeof owner) => renderTask({ state: { ...state, owner: detail, detail, selectedId: "other" } });
    observedHeaderRole = "worker";
    await show(running);
    expect(headerProps.notice).toBe("Worker for Lead laptop");
    observedHeaderRole = "ordinary";
    headerSourceEpoch++;
    await show(ended);
    expect(headerProps.notice).toBe("Collaboration ended · Lead laptop");
    expect(headerProps.detailsOnly).toBe(true);
    expect(host.querySelector('[data-testid="task-composer"]')).toBeNull();
    await show(owner);
    expect(headerProps.notice ?? "").not.toContain("Lead laptop");
    expect(headerProps.detailsOnly).toBe(false);
  });

  it("holds a manual unread mark arriving on an open phone until the original task is reopened", async () => {
    const read = unreadTaskProjection(), marked = unreadTaskProjection();
    for (const snapshot of [read.owner, read.detail]) snapshot.sessions.find(task => task.sessionId === "current")!.attention!.unread = false;
    for (const snapshot of [marked.owner, marked.detail]) {
      const value = snapshot.sessions.find(task => task.sessionId === "current")!.attention!;
      value.manualUnread = true;
      value.subjectCursor = value.attentionCursor;
    }
    state = { ...state, owner: read.owner, detail: read.detail };
    await renderTask();
    await act(async () => showTaskTimelineRows!());
    state = { ...state, owner: marked.owner, detail: marked.detail };
    await renderTask();
    await act(async () => showTaskTimelineRows!());
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(acknowledgeSessionAttention).not.toHaveBeenCalled();
    await act(async () => root.render(null));
    await renderTask();
    await act(async () => showTaskTimelineRows!());
    await act(async () => vi.advanceTimersByTimeAsync(200));
    expect(acknowledgeSessionAttention).toHaveBeenCalledExactlyOnceWith("profile/1", "current",
      expect.objectContaining({ cursor: expect.objectContaining(marked.attentionCursor) }),
      { kind: "viewed", taskKey: "profile/current/0", signal: expect.any(AbortSignal) });
  });

  it("waits for the synced task body to be visible in the foreground and retires an unfinished dwell", async () => {
    const projection = unreadTaskProjection();
    state = { ...state, owner: projection.owner, detail: projection.detail };
    await renderTask();
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(acknowledgeSessionAttention).not.toHaveBeenCalled();

    await act(async () => showTaskTimelineRows!());
    await act(async () => vi.advanceTimersByTimeAsync(199));
    expect(acknowledgeSessionAttention).not.toHaveBeenCalled();
    await act(async () => root.render(null));
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(acknowledgeSessionAttention).not.toHaveBeenCalled();

    await renderTask();
    await act(async () => showTaskTimelineRows!());
    await act(async () => vi.advanceTimersByTimeAsync(200));
    expect(acknowledgeSessionAttention).toHaveBeenCalledExactlyOnceWith("profile/1", "current", expect.objectContaining({
      cursor: expect.objectContaining(projection.attentionCursor)
    }), { kind: "viewed", taskKey: "profile/current/0", signal: expect.any(AbortSignal) });
  });

  it.each(["android", "ios"] as const)("bounds the %s task title dots while retaining all tag names", async platform => {
    platformOS = platform;
    const tags = Array.from({ length: 32 }, (_, index) => create(TaskTagSchema, {
      taskTagId: `tag-${index}`, name: `Tag ${index}`, color: TaskTagColor.BLUE
    }));
    state = { ...state, detail: create(SnapshotSchema, { ...state.detail!, sessions: state.detail!.sessions.map(session =>
      session.sessionId === "current" ? create(SessionSchema, { ...session, taskTags: tags }) : session) }) };

    await renderTask();

    expect(headerProps.titleAccessory).toMatchObject({ props: { maximum: 7, tags } });
  });

  it("offers current-task rename, pin and archive/restore with the exact task and read-only exclusions", async () => {
    await renderTask();
    expect(headerProps.actions.filter(action => ["rename", "pin", "archive", "delete"].includes(action.id)).map(action => action.id))
      .toEqual(["rename", "pin", "archive", "delete"]);
    await act(async () => headerProps.actions.find(action => action.id === "pin")!.onPress());
    await act(async () => headerProps.actions.find(action => action.id === "archive")!.onPress());
    expect(setSessionPinned).toHaveBeenCalledExactlyOnceWith("current", false);
    expect(prepareSessionArchive).toHaveBeenCalledExactlyOnceWith("current");
    expect(setSessionArchived).toHaveBeenCalledExactlyOnceWith("current", true, archiveConfirmation);
    expect(onBack).toHaveBeenCalledOnce();
    state = { ...state, detail: create(SnapshotSchema, { ...state.detail!, sessions: state.detail!.sessions.map(session =>
      create(SessionSchema, { ...session, archived: session.sessionId === "current" })) }) };
    await renderTask();
    expect(headerProps.actions.find(action => action.id === "archive")?.label).toBe(message("common.restore"));
    await act(async () => headerProps.actions.find(action => action.id === "archive")!.onPress());
    expect(setSessionArchived).toHaveBeenLastCalledWith("current", false);
    expect(onBack).toHaveBeenCalledOnce();
    state = { ...state, status: "offline" }; await renderTask();
    for (const action of headerProps.actions.filter(action => ["rename", "pin", "archive", "delete"].includes(action.id))) expect(action.disabled).toBe(true);
    state = { ...state, status: "connected", taskSource: { kind: "joined" } as MobileState["taskSource"] }; await renderTask();
    expect(headerProps.actions.some(action => ["rename", "pin", "archive", "delete"].includes(action.id))).toBe(false);
    state = { ...state, taskSource: undefined }; observedHeaderRole = "worker"; headerSourceEpoch++; await renderTask();
    expect(headerProps.actions.some(action => ["rename", "pin", "archive", "delete"].includes(action.id))).toBe(false);
  });

  it("keeps the task page for an external archive, a cancelled or rejected archive, and a retired local result", async () => {
    const activeDetail = state.detail!;
    const setVisibleArchive = async (archived: boolean) => {
      state = { ...state, detail: create(SnapshotSchema, { ...activeDetail, sessions: activeDetail.sessions.map(session =>
        session.sessionId === "current" ? create(SessionSchema, { ...session, archived }) : session) }) };
      await renderTask();
    };
    const archive = async () => act(async () => headerProps.actions.find(action => action.id === "archive")!.onPress());
    await setVisibleArchive(true);
    expect(headerProps.actions.find(action => action.id === "archive")?.label).toBe(message("common.restore"));
    expect(onBack).not.toHaveBeenCalled();
    await setVisibleArchive(false);
    prepareSessionArchive.mockResolvedValueOnce({ preview: { hasWorktree: true, gitOperation: false, dirty: true,
      activeBoundScheduleCount: 0, activeBoundScheduleNames: [], archiveConfirmation }, archive: vi.fn() });
    await archive();
    const buttons = alert.mock.calls.at(-1)![2] as { style?: string; onPress?: () => void }[];
    await act(async () => buttons.find(action => action.style === "cancel")!.onPress!());
    expect(setSessionArchived).not.toHaveBeenCalled();
    setSessionArchived.mockResolvedValueOnce(false);
    await archive();
    expect(onBack).not.toHaveBeenCalled();
    let finishArchive: ((accepted: boolean) => void) | undefined;
    setSessionArchived.mockImplementationOnce(() => new Promise(resolve => { finishArchive = resolve; }));
    await archive();
    expect(finishArchive).toBeTypeOf("function");
    state = { ...state, selectedId: "other" }; await renderTask();
    await act(async () => finishArchive?.(true));
    expect(onBack).not.toHaveBeenCalled();
  });

  it("keeps AI titles as drafts, restores cancel and retires late suggestions after manual typing or task change", async () => {
    await renderTask();
    const openRename = async () => act(async () => headerProps.actions.find(action => action.id === "rename")!.onPress());
    await openRename();
    expect(host.querySelector<HTMLInputElement>(`input[aria-label="${message("home.taskName")}"]`)?.value).toBe("Alpha");
    await press(message("task.renameSuggest"));
    expect(renameSession).not.toHaveBeenCalled();
    expect(host.querySelector<HTMLInputElement>(`input[aria-label="${message("home.taskName")}"]`)?.value).toBe("Suggested title");
    await press(message("common.cancel")); await openRename();
    expect(host.querySelector<HTMLInputElement>(`input[aria-label="${message("home.taskName")}"]`)?.value).toBe("Alpha");
    let resolve!: (value: ReturnType<typeof create<typeof SuggestSessionTitleResponseSchema>>) => void;
    suggestTaskTitle.mockImplementationOnce(() => new Promise(accept => { resolve = accept; }));
    await press(message("task.renameSuggest")); const firstSignal = suggestTaskTitle.mock.calls.at(-1)![1];
    await type(message("home.taskName"), "Manual title");
    expect(firstSignal.aborted).toBe(true);
    await act(async () => resolve(create(SuggestSessionTitleResponseSchema, { title: "Stale AI", status: SessionTitleSuggestionStatus.OK })));
    expect(host.querySelector<HTMLInputElement>(`input[aria-label="${message("home.taskName")}"]`)?.value).toBe("Manual title");
    await press(message("common.rename"));
    expect(renameSession).toHaveBeenCalledExactlyOnceWith("current", "Manual title");
    await openRename();
    suggestTaskTitle.mockImplementationOnce(() => new Promise(accept => { resolve = accept; }));
    await press(message("task.renameSuggest")); const retired = suggestTaskTitle.mock.calls.at(-1)![1];
    state = { ...state, selectedId: "other" }; await renderTask();
    expect(retired.aborted).toBe(true);
    await act(async () => resolve(create(SuggestSessionTitleResponseSchema, { title: "Retired title", status: SessionTitleSuggestionStatus.OK })));
    expect(host.querySelector<HTMLInputElement>(`input[aria-label="${message("home.taskName")}"]`)).toBeNull();
    expect(renameSession).toHaveBeenCalledTimes(1);
    await openRename(); await press(message("common.rename"));
    expect(renameSession).toHaveBeenCalledTimes(1);
  });

  it("shows the active lead warning in both task menus and rejects stale or dismissed confirmations", async () => {
    const setLead = (active: boolean) => {
      const owner = create(SnapshotSchema, { ...state.owner!, sessions: state.owner!.sessions.map(item =>
        create(SessionSchema, { ...item, activeCollaborationLead: active && item.sessionId === "current" })) });
      state = { ...state, owner, detail: owner };
    };
    setLead(true);
    await render({ state });
    await option(message("common.deleteTask"));
    const warning = message("home.deleteActiveLead");
    const destructive = () => (alert.mock.calls.at(-1)![2] as { style?: string; onPress?: () => void }[])
      .find(action => action.style === "destructive")!.onPress!;
    expect(alert.mock.calls.at(-1)![1]).toContain(warning);
    const stale = destructive();
    setLead(false);
    await act(async () => stale());
    expect(deleteSession).not.toHaveBeenCalled();
    await render({ state });
    await option(message("common.deleteTask"));
    expect(alert.mock.calls.at(-1)![1]).toBe(message("home.deleteBody"));
    const dismissed = destructive();
    (alert.mock.calls.at(-1)![3] as { onDismiss: () => void }).onDismiss();
    await act(async () => dismissed());
    expect(deleteSession).not.toHaveBeenCalled();
    setLead(true);
    await renderTask();
    await act(async () => headerProps.actions.find(action => action.id === "delete")!.onPress());
    expect(alert.mock.calls.at(-1)![1]).toContain(warning);
    const approved = destructive();
    await act(async () => { approved(); approved(); });
    expect(deleteSession).toHaveBeenCalledExactlyOnceWith("current");
  });

  it("requires exact delete confirmation, preserves cancel, and rejects an old connection's or older occurrence's alert", async () => {
    await renderTask();
    const chooseDelete = async () => act(async () => headerProps.actions.find(action => action.id === "delete")!.onPress());
    await chooseDelete();
    const first = alert.mock.calls.at(-1)![2] as { style?: string; onPress?: () => void }[];
    expect(deleteSession).not.toHaveBeenCalled();
    await act(async () => first.find(action => action.style === "cancel")!.onPress!());
    await act(async () => first.find(action => action.style === "destructive")!.onPress!());
    expect(deleteSession).not.toHaveBeenCalled();
    await chooseDelete(); const retired = alert.mock.calls.at(-1)![2] as typeof first;
    state = { ...state, activeProfileId: "replacement-profile" }; await renderTask();
    await act(async () => retired.find(action => action.style === "destructive")!.onPress!());
    expect(deleteSession).not.toHaveBeenCalled();
    await chooseDelete(); const oldOccurrence = alert.mock.calls.at(-1)![2] as typeof first;
    await chooseDelete(); const current = alert.mock.calls.at(-1)![2] as typeof first;
    await act(async () => oldOccurrence.find(action => action.style === "destructive")!.onPress!());
    expect(deleteSession).not.toHaveBeenCalled();
    await act(async () => current.find(action => action.style === "destructive")!.onPress!());
    expect(deleteSession).toHaveBeenCalledExactlyOnceWith("current");
  });

  it.each([SessionTitleSuggestionStatus.NO_MATERIAL, SessionTitleSuggestionStatus.PROVIDER_UNAVAILABLE,
    SessionTitleSuggestionStatus.GENERATION_FAILED])("retains a manual title after suggestion status %s and retries only on a new press", async status => {
    await renderTask();
    await act(async () => headerProps.actions.find(action => action.id === "rename")!.onPress());
    await type(message("home.taskName"), "Keep this draft");
    suggestTaskTitle.mockResolvedValueOnce(create(SuggestSessionTitleResponseSchema, { status }));
    await press(message("task.renameSuggest"));
    expect(host.querySelector<HTMLInputElement>(`input[aria-label="${message("home.taskName")}"]`)?.value).toBe("Keep this draft");
    expect(host.textContent).toContain(message(status === SessionTitleSuggestionStatus.NO_MATERIAL ? "task.renameNoMaterial"
      : status === SessionTitleSuggestionStatus.PROVIDER_UNAVAILABLE ? "task.renameProviderUnavailable" : "task.renameFailed"));
    expect(renameSession).not.toHaveBeenCalled(); expect(suggestTaskTitle).toHaveBeenCalledOnce();
    await press(message("task.renameSuggest"));
    expect(suggestTaskTitle).toHaveBeenCalledTimes(2); expect(renameSession).not.toHaveBeenCalled();
    await press(message("common.rename"));
    expect(renameSession).toHaveBeenCalledExactlyOnceWith("current", "Suggested title");
  });
  it("opens a paired Partner call from its task header, saves the model and returns from the live call bar", async () => {
    const { MobilePartnerVoiceSurface } = await import("./MobilePartnerVoiceSurface");
    safeAreaBottom = 34;
    const partner = { id: profilePartner.partnerId, name: "Ada", sessionId: "current", generation: 1n };
    learningPartner = { ...profilePartner, canonicalSessionId: partner.sessionId, homeTargetId: "dialogue" };
    let sequence = 0;
    const model = { backendId: "pi", providerId: "account", modelId: "realtime", providerName: "Provider", displayName: "Duplex" };
    const previous = { callId: "previous", sessionId: partner.sessionId, sessionGeneration: 1n, startedAtMs: 1000n, endedAtMs: 2000n };
    const control = vi.fn<MobilePartnerVoiceTransport["control"]>(async (_target, request, signal) => {
      if (request.action === VoiceAction.SNAPSHOT && request.callId === previous.callId) return create(ControlDesktopVoiceConversationResponseSchema, {
        call: { ...previous, turns: [{ id: "turn", role: "user", text: "Earlier transcript", complete: true }] }
      });
      if (request.action === VoiceAction.REALTIME_READ) return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("ended")), { once: true });
      });
      return create(ControlDesktopVoiceConversationResponseSchema, { realtimeModels: [model], history: [previous],
        ...(request.preference ? { preference: request.preference } : {}), ...(request.action === VoiceAction.START ? { call: { callId: request.callId } } : {}) });
    });
    partnerVoicePort = { ownerKey: "paired", list: async () => [partner], assertCurrent: () => {}, control, newId: () => "voice-" + ++sequence };
    await renderTask();
    const renderSurface = () => act(async () => root.render(createElement(MobilePartnerVoiceSurface, { client, colors, locale: "en", enabled: true,
      children: createElement(TaskScreen, taskProps) })));
    await renderSurface();
    const action = headerProps.actions.find(item => item.id === "partner-voice");
    expect(action?.disabled).toBe(false); await act(async () => action!.onPress());
    expect(host.textContent).not.toContain("Earlier transcript");
    await press(new Date(1000).toLocaleString("en")); expect(host.textContent).toContain("Earlier transcript");
    await press("Provider · Duplex"); await press("Qwen Audio Realtime"); await press("None"); await press("Provider · Duplex"); await press("cedar"); await press("Start call");
    expect(control.mock.calls.filter(args => args[1].action === VoiceAction.SAVE_PREFERENCE).map(args => args[1].preference?.realtime?.protocol))
      .toEqual(["openai-realtime", "qwen-audio-realtime", undefined, "openai-realtime", "openai-realtime"]);
    expect(control.mock.calls.find(args => args[1].action === VoiceAction.START)?.[1].selection?.voice).toBe("cedar");
    expect(partnerCallAudio.start).toHaveBeenCalledOnce();
    await press("Close");
    const bannerStyle = () => JSON.parse(button("Ada · Listening").getAttribute("data-native-style")!);
    expect(bannerStyle()).toContainEqual(expect.objectContaining({ minHeight: 78, paddingBottom: 42 }));
    safeAreaBottom = 0; await renderSurface();
    expect(bannerStyle()).toContainEqual(expect.objectContaining({ minHeight: 44, paddingBottom: 8 }));
    await press("Ada · Listening"); await press("Mute"); await press("End call");
    expect(control.mock.calls.map(args => args[1].action)).toEqual([
      VoiceAction.SNAPSHOT, VoiceAction.SNAPSHOT, ...Array(5).fill(VoiceAction.SAVE_PREFERENCE), VoiceAction.START, VoiceAction.REALTIME_READ, VoiceAction.END
    ]);
    expect(partnerCallAudio.stop).toHaveBeenCalledOnce();
  });
  it.each(["memory", "skills"] as const)("opens original %s settings through an actual assistant learning footer without navigating the task", async destination => {
    learningPartner = { ...profilePartner, canonicalSessionId: "current", homeTargetId: "dialogue" };
    const completion = create(EventSchema, { eventId: "original-completion", identity: { sessionId: "current", runId: "run", backendId: "backend" },
      cursor: { generation: 1n, sequence: 5n }, occurredAt: { seconds: 1n, nanos: 0 },
      payload: { kind: { case: "messageCompleted", value: { messageId: "original-reply", role: MessageRole.ASSISTANT,
        blocks: [{ content: { case: "text", value: "Useful original reply." } }], learning: { revision: { value: 2n }, receipts: [{
          kind: destination === "memory" ? PartnerLearningKind.MEMORY : PartnerLearningKind.SKILL,
          entryId: "saved", title: "Release", action: PartnerLearningAction.CREATED }] } } } } });
    const originalDetail = state.detail;
    if (!originalDetail) throw new Error("Task fixture requires its original detail Snapshot.");
    state = { ...state, detail: create(SnapshotSchema, { ...originalDetail, timeline: [completion] }) };
    await renderTask();
    expect(host.querySelector('[data-testid="message.learningFooter"]')).not.toBeNull();
    await press(destination === "memory" ? "Memory saved: Release" : "Skill created: Release");
    expect(host.querySelector('[data-testid="learning-settings"]')?.textContent).toBe(destination);
    expect(learningProfileProps?.transport?.ownerKey).toBe("original-partner-owner");
    expect(learningProfileProps?.partner?.partnerId).toBe(profilePartner.partnerId);
    expect(select).not.toHaveBeenCalled();
    expect(state.selectedId).toBe("current");
  });
  it("keeps saved nontext assistant feedback out of the learning footer without discarding its receipt", async () => {
    learningPartner = { ...profilePartner, canonicalSessionId: "current", homeTargetId: "dialogue" };
    const completion = create(EventSchema, { eventId: "nontext-completion", identity: { sessionId: "current", runId: "run", backendId: "backend" },
      cursor: { generation: 1n, sequence: 5n }, occurredAt: { seconds: 1n, nanos: 0 }, payload: { kind: { case: "messageCompleted", value: {
        messageId: "nontext", role: MessageRole.ASSISTANT, blocks: [{ content: { case: "toolCall", value: { callId: "call", name: "Saved", input: "{}" } } }],
        learning: { revision: { value: 2n }, receipts: [{ kind: PartnerLearningKind.MEMORY, entryId: "memory", title: "Release", action: PartnerLearningAction.CREATED }] }
      } } } });
    const originalDetail = state.detail;
    if (!originalDetail) throw new Error("Task fixture requires its original detail Snapshot.");
    state = { ...state, detail: create(SnapshotSchema, { ...originalDetail, timeline: [completion] }) };
    await renderTask();
    expect(host.querySelector('[data-testid="message.learningFooter"]')).toBeNull();
    expect(learningProfileProps?.visible).toBe(false);
    expect(select).not.toHaveBeenCalled();
    const { timelineRows } = await import("./timeline");
    expect(timelineRows([completion])[0]).toMatchObject({ completed: true, assistantBodyPresent: false, learning: { revision: 2n } });
  });
  it("keeps the current row and the host's query/filter across drawer and persistent mounts", async () => {
    await render();
    expect(button(mobileMessage("en", "home.openTask", { name: "Alpha" })).getAttribute("aria-selected")).toBe("true");
    await type(message("home.search"), "Beta");
    await act(async () => vi.advanceTimersByTimeAsync(180));
    expect(searchHome).toHaveBeenLastCalledWith("Beta", "active");
    expect(host.textContent).toContain("Beta"); expect(host.textContent).not.toContain("Alpha");
    await press(message("home.filter.archived"));
    expect(viewState).toEqual({ search: "Beta", statusFilter: "archived", taskInbox: false });
    await act(async () => root.unmount()); root = createRoot(host);
    await render({ host: "persistent" });
    expect(host.querySelector<HTMLInputElement>(`input[aria-label="${message("home.search")}"]`)?.value).toBe("Beta");
    expect(button(message("home.filter.archived")).getAttribute("aria-selected")).toBe("true");
    expect(host.textContent).not.toContain("Alpha");
  });

  it("keeps the iOS bottom search caret through results, clears in place and resets on the next computer", async () => {
    platformOS = "ios";
    platformVersion = "26.2";
    const searchLabel = message("home.search");
    const field = () => host.querySelector<HTMLInputElement>(`input[aria-label="${searchLabel}"]`)!;
    await render({ host: "home" });
    const original = field();
    await act(async () => original.focus());
    await type(searchLabel, "no match");
    // Native can receive the rest of the text before React renders the earlier result.
    original.value = "no match for this fixture";
    original.setSelectionRange(11, 11);
    await render({ state: { ...state, homeSearchQuery: "no match", homeSearchStatus: "ready" } });
    expect(field()).toBe(original);
    expect(original.value).toBe("no match for this fixture");
    expect(original.selectionStart).toBe(11);
    await type(searchLabel, original.value);
    await act(async () => vi.advanceTimersByTimeAsync(180));
    expect(searchHome).toHaveBeenLastCalledWith("no match for this fixture", "active");
    await press(message("conversationSearch.clear"));
    expect(original.value).toBe("");
    expect(document.activeElement).toBe(original);
    await type(searchLabel, "workspace PDF");
    await render({ state: { ...state, activeProfileId: "another-computer" }, viewState: { search: "", statusFilter: "active" } });
    expect(field()).not.toBe(original);
    expect(field().value).toBe("");
  });

  it("uses the current project or Dialogue for a moved task with the original execution Target", async () => {
    const original = state.owner!;
    const owner = (projectId: string | undefined) => create(SnapshotSchema, { ...original,
      targets: [...original.targets, create(TargetSchema, { targetId: "destination", workspaceId: "destination-workspace", backendId: "backend", displayName: "Destination" })],
      workspaces: [
        create(WorkspaceDescriptorSchema, { targetId: "project", workspaceId: "project-workspace", kind: WorkspaceKind.USER_PROJECT }),
        create(WorkspaceDescriptorSchema, { targetId: "destination", workspaceId: "destination-workspace", kind: WorkspaceKind.USER_PROJECT })
      ],
      sessions: original.sessions.map(session => session.sessionId === "other" ? create(SessionSchema, { ...session, projectId }) : session)
    });
    await render({ state: { ...state, owner: owner("project") }, runNavigation: undefined, host: "home" });
    expect(button("Open task Beta").textContent).toContain("Project ·");
    expect(button("Open task Beta").closest("section")?.firstElementChild?.textContent).toBe("Project");
    const moved = owner("destination");
    await render({ state: { ...state, owner: moved } });
    expect(button("Open task Beta").textContent).toContain("Destination ·");
    expect(button("Open task Beta").closest("section")?.firstElementChild?.textContent).toBe("Destination");
    expect(moved.sessions.find(session => session.sessionId === "other")?.targetId).toBe("project");
    await type(message("home.search"), "Destination");
    await press("Open task Beta");
    expect(select).toHaveBeenLastCalledWith("other");
    expect(onSelect).toHaveBeenLastCalledWith(undefined);
    await type(message("home.search"), "");
    await render({ state: { ...state, owner: owner(undefined) } });
    expect(button("Open task Beta").textContent).toContain(`${message("home.section.dialogue")} ·`);
    expect(button("Open task Beta").closest("section")?.firstElementChild?.textContent).toBe(message("home.section.dialogue"));
  });

  it("restores multi-select filters from only their paired source and ignores stale or malformed selections", async () => {
    const owner = create(SnapshotSchema, { snapshotId: "owner", generation: 1n, revision: { value: 1n },
      targets: state.owner!.targets, connections: state.owner!.connections,
      backends: [{ backendId: "codex" }, { backendId: "pi" }],
      sessions: ["codex", "pi"].map((backendId, index) => ({ sessionId: backendId, backendId, displayName: backendId + " review",
        state: SessionState.WAITING, targetId: "dialogue", listOrigin: { partnerId: index ? "pat" : "lee" },
        taskSource: { extensionId: "review", installationId: index ? "current-install" : "previous-install" } }))
    });
    const paired = JSON.stringify([state.activeProfileId, state.origin, state.node?.serverId]);
    const local = { profileScope: paired, partnerId: "pat" }, remote = { profileScope: "other", partnerId: "lee" };
    const storage = { getItem: async (key: string) => key === "joko.mobile.home-display.v1.pair" ? JSON.stringify({
      backendId: ["pi", "codex", 42, "pi"], creators: [local, local, remote, { partnerId: "lee" }], hideScheduledTasks: "true",
      taskSource: [{ profileScope: paired, installationId: "current-install" }, { profileScope: "other", installationId: "previous-install" }],
      inboxFilters: { backendId: "codex", creators: [null, {}], taskSource: false }
    }) : null, setItem: vi.fn(async (_key: string, _value: string) => {}) };
    const Home = ({ source }: { source: string }) => {
      const { view, change } = useMobileHomeViewPreference(source, storage);
      return createElement(SessionsScreen, { ...props, state: { ...state, owner }, viewState: view, onViewStateChange: change });
    };
    const titles = () => Array.from(host.querySelectorAll('[data-testid="home-list"] button[aria-label^="Open task "]'))
      .map(row => row.getAttribute("aria-label")!.slice("Open task ".length)).sort();
    await act(async () => root.render(createElement(Home, { source: "pair" })));
    expect(titles()).toEqual(["pi review"]);
    await press(message("taskInbox.title"));
    expect(titles()).toEqual(["codex review"]);
    await press(message("home.display"));
    await press(message("home.display.reset"));
    await press(message("common.close"));
    expect(titles()).toEqual(["codex review", "pi review"]);
    const stored = JSON.parse(String(storage.setItem.mock.calls.at(-1)?.[1]));
    expect(stored).toMatchObject({ backendId: ["pi", "codex"], creators: [local, remote], hideScheduledTasks: false,
      inboxFilters: { backendId: null, projectFilter: "all" } });
    await press(message("home.filter.active"));
    expect(titles()).toEqual(["pi review"]);
    await act(async () => root.render(createElement(Home, { source: "another" })));
    expect(titles()).toEqual(["codex review", "pi review"]);
  });

  it("keeps source filters independent for tasks, inbox and search and never celebrates a filtered empty inbox", async () => {
    const data = create(SnapshotSchema, { snapshotId: "owner", generation: 1n, revision: { value: 1n },
      targets: state.owner!.targets, connections: state.owner!.connections, sessions: [
      { sessionId: "group", displayName: "Report group", state: SessionState.WAITING, targetId: "dialogue",
        listOrigin: { createdByTask: true, groupAssistant: true } },
      { sessionId: "plugin", displayName: "Report plugin", state: SessionState.WAITING, targetId: "dialogue",
        taskSource: { extensionId: "sample", installationId: "0123456789" }, listOrigin: { createdByTask: true } },
      { sessionId: "quiet", displayName: "Report child", state: SessionState.IDLE, targetId: "dialogue", listOrigin: { createdByTask: true } },
      { sessionId: "im", displayName: "Report chat", state: SessionState.WAITING, targetId: "dialogue", messagingOrigin: true },
      { sessionId: "routine", displayName: "Report routine", state: SessionState.WAITING, targetId: "dialogue",
        listOrigin: { partnerId: "partner", partnerRoutine: true } }
    ] });
    const titles = () => Array.from(host.querySelectorAll('[data-testid="home-list"] button[aria-label^="Open task "]'))
      .map(row => row.getAttribute("aria-label")!.slice("Open task Report ".length)).sort();
    await render({ state: { ...state, owner: data } });
    expect(titles()).toEqual(["chat", "child", "group", "plugin", "routine"]);
    await press(message("home.display"));
    await press(message("home.display.hideScheduled"));
    await press(message("home.display.hideMessaging"));
    await press(message("home.display.hideChildren"));
    expect(titles()).toEqual(["group", "plugin"]);
    await press(message("home.display.noCreators"));
    expect(titles()).toEqual(["plugin"]);
    await press("sample · 01234567");
    await press(message("common.close"));
    expect(viewState.display?.taskSource).toMatchObject([{ installationId: "0123456789" }]);
    await press(message("taskInbox.title"));
    expect(titles()).toEqual(["chat", "child", "group", "plugin", "routine"]);
    await press(message("home.display"));
    await press(message("home.display.ordinary"));
    await press(message("home.display.noCreators"));
    expect(titles()).toEqual(["chat", "child"]);
    await press(message("home.display.hideChildren"));
    expect(titles()).toEqual(["chat"]);
    await press(message("home.display.hideMessaging"));
    await press(message("common.close"));
    expect(titles()).toEqual([]);
    expect(host.textContent).toContain(message("home.empty.filters"));
    expect(host.textContent).not.toContain(message("taskInbox.caughtUp"));
    expect(host.textContent).not.toContain(message("taskInbox.cleared"));
    await type(message("home.search"), "Report");
    expect(titles()).toEqual(["chat", "child", "group", "plugin", "routine"]);
    await press(message("home.searchFilters"));
    await press(message("home.display.pluginsOnly"));
    await press(message("common.close"));
    expect(titles()).toEqual(["plugin"]);
    await type(message("home.search"), "");
    expect(titles()).toEqual([]);
    await press(message("home.display"));
    await press(message("home.display.reset"));
    await press(message("common.close"));
    expect(titles()).toEqual(["chat", "child", "group", "plugin", "routine"]);
    await press(message("home.filter.active"));
    expect(titles()).toEqual(["plugin"]);
  });

  it("filters ordinary tasks by project, Agent and activity and restores the selected order for the original pairing", async () => {
    const now = Date.UTC(2026, 10, 18, 17);
    vi.setSystemTime(now);
    const timestamp = (offsetSeconds: number) => create(TimestampSchema, { seconds: BigInt(now / 1_000 + offsetSeconds) });
    const project = (id: string) => create(TargetSchema, { targetId: id, workspaceId: `workspace-${id}`, displayName: "Twin project", backendId: "codex", state: TargetState.ACTIVE });
    const workspace = (id: string) => create(WorkspaceDescriptorSchema, { targetId: id, workspaceId: `workspace-${id}`,
      displayName: "Twin project", serverPathDisplay: `/${id}`, kind: WorkspaceKind.USER_PROJECT });
    const makeTask = (name: string, projectId: string, backendId: string, created: number, activity: number) =>
      create(SessionSchema, { sessionId: `${backendId}-${name.toLowerCase().replaceAll(" ", "-")}`, displayName: name,
        projectId, targetId: projectId, backendId, state: SessionState.IDLE,
        createdAt: timestamp(created), lastActivityAt: timestamp(activity) });
    const pinned = create(SessionSchema, { ...makeTask("Evergreen", "west", "pi", -200_000, -100_000), pinned: true });
    const running = makeTask("Running east", "east", "codex", -800, -120);
    const archived = create(SessionSchema, { ...makeTask("Archived east", "east", "codex", -1_000, -15), archived: true, state: SessionState.ARCHIVED });
    const owner = create(SnapshotSchema, { ...state.owner!, targets: [project("east"), project("west")],
      workspaces: [workspace("east"), workspace("west")],
      backends: [create(BackendDescriptorSchema, { backendId: "codex", displayName: "Codex" }), create(BackendDescriptorSchema, { backendId: "pi", displayName: "Pi" })],
      sessions: [
        running, makeTask("Newest activity", "east", "codex", -800, -10), makeTask("Newest creation", "east", "codex", -100, -60),
        makeTask("At cutoff", "east", "codex", -100_000, -86_400), makeTask("Newest creation", "east", "pi", -150, -20),
        makeTask("West task", "west", "codex", -200, -20), pinned, archived
      ]
    });
    state = { ...state, owner };
    const values = new Map<string, string>();
    const storage = { getItem: async (key: string) => values.get(key) ?? null, setItem: async (key: string, value: string) => { values.set(key, value); } };
    const Home = ({ source }: { source: string }) => {
      const { view, change } = useMobileHomeViewPreference(source, storage);
      return createElement(SessionsScreen, { ...props, state, viewState: view, onViewStateChange: change });
    };
    const titles = () => Array.from(host.querySelectorAll('[data-testid="home-list"] button[aria-label^="Open task "]'))
      .map(row => row.getAttribute("aria-label")!.slice("Open task ".length));
    const openDisplay = () => press(message("home.display"));
    const closeDisplay = () => press(message("common.close"));
    await act(async () => root.render(createElement(Home, { key: "before", source: "original-pairing" })));
    expect(titles()).toContain("West task");
    expect(titles().filter(title => title === "Newest creation")).toHaveLength(2);
    await openDisplay();
    await press("Twin project · /east");
    await press("Codex");
    await press(message("home.display.activity.1d"));
    await closeDisplay();
    expect(titles()).toEqual(["Evergreen", "Newest activity", "Newest creation", "Running east", "At cutoff"]);
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(titles()).toEqual(["Evergreen", "Newest activity", "Newest creation", "Running east"]);
    await type(message("home.search"), "West task");
    expect(titles()).toEqual(["West task"]);
    await type(message("home.search"), "");
    await press(message("home.filter.archived"));
    expect(titles()).toEqual(["Archived east"]);
    await openDisplay();
    await press("Pi");
    expect(titles()).toEqual(["Archived east"]);
    await press("Codex");
    await closeDisplay();
    expect(titles()).toEqual([]);
    expect(host.querySelector('[data-testid="home-list"]')?.textContent).toBe(message("home.empty.filters"));
    await openDisplay();
    await press("Codex");
    await press("Pi");
    await closeDisplay();
    await press(message("home.filter.active"));

    await openDisplay();
    await press(message("home.display.sort.created"));
    await closeDisplay();
    expect(titles()).toEqual(["Evergreen", "Newest creation", "Newest activity", "Running east"]);
    await openDisplay();
    await press(message("home.display.sort.priority"));
    await closeDisplay();
    expect(titles()).toEqual(["Evergreen", "Newest activity", "Newest creation", "Running east"]);
    state = { ...state, owner: create(SnapshotSchema, { ...owner, sessions: owner.sessions.map(session =>
      session.sessionId === running.sessionId ? create(SessionSchema, { ...session, state: SessionState.RUNNING }) : session) }) };
    await act(async () => root.render(createElement(Home, { key: "before", source: "original-pairing" })));
    expect(titles()).toEqual(["Evergreen", "Running east", "Newest activity", "Newest creation"]);

    await act(async () => root.render(createElement(Home, { key: "cold", source: "original-pairing" })));
    expect(titles()).toEqual(["Evergreen", "Running east", "Newest activity", "Newest creation"]);
    await openDisplay();
    await press(message("home.display.reset"));
    await closeDisplay();
    expect(titles()).toEqual(expect.arrayContaining(["West task", "At cutoff"]));
    expect(titles().filter(title => title === "Newest creation")).toHaveLength(2);
    await act(async () => root.render(createElement(Home, { key: "cold", source: "another-pairing" })));
    expect(titles().indexOf("Newest activity")).toBeLessThan(titles().indexOf("Running east"));
  });

  it("folds a long project and opens its full list at the original status with a separate scroll position", async () => {
    const now = Date.UTC(2026, 10, 18, 17);
    vi.setSystemTime(now);
    const timestamp = (offsetSeconds: number) => create(TimestampSchema, { seconds: BigInt(now / 1_000 + offsetSeconds) });
    const target = (id: string, name: string) => create(TargetSchema, { targetId: id, workspaceId: id, displayName: name, backendId: "backend", state: TargetState.ACTIVE });
    const workspace = (id: string, name: string) => create(WorkspaceDescriptorSchema, { targetId: id, workspaceId: id,
      displayName: name, serverPathDisplay: `/${id}`, kind: WorkspaceKind.USER_PROJECT });
    const makeTask = (id: string, name: string, projectId: string, index: number, archived = false) => create(SessionSchema, {
      sessionId: id, displayName: name, targetId: index === 5 ? "other" : projectId, projectId, backendId: "backend", archived,
      state: archived ? SessionState.ARCHIVED : SessionState.IDLE,
      createdAt: timestamp(-100_000 - index), lastActivityAt: timestamp(index === 8 ? -3_600 : -90_000 - index)
    });
    const ordinary = Array.from({ length: 8 }, (_, index) => makeTask(`sample-${index + 1}`, `Sample ${index + 1}`, "project", index + 1));
    const current = makeTask("other-current", "Other active", "other", 0);
    const owner = create(SnapshotSchema, { ...state.owner!, targets: [target("project", "Long project"), target("other", "Other project")],
      workspaces: [workspace("project", "Long project"), workspace("other", "Other project")],
      sessions: [...ordinary, current, makeTask("project-finished", "Finished P", "project", 0, true), makeTask("other-finished", "Finished Q", "other", 0, true)] });
    const scrollOffsets = new Map<string, number>();
    await render({ state: { ...state, owner, selectedId: current.sessionId }, currentSessionId: current.sessionId, scrollOffsets,
      viewState: { search: "", statusFilter: "active", display: { ...DEFAULT_MOBILE_HOME_DISPLAY, sortBy: "created" } } });
    const list = () => host.querySelector('[data-testid="home-list"]')!;
    const viewAll = mobileMessage("en", "home.projectViewAll", { count: 8 });
    const back = mobileMessage("en", "common.backTo", { label: message("common.tasks") });
    expect(list().textContent).toContain("Sample 5");
    expect(list().textContent).toContain("Sample 8");
    expect(list().textContent).not.toContain("Sample 6");
    expect(list().textContent).not.toContain("Sample 7");
    await press("Long project");
    expect(button("Long project").getAttribute("aria-expanded")).toBe("false");
    expect(list().textContent).not.toContain("Sample 1");
    expect(list().textContent).toContain("Other active");
    expect(list().textContent).not.toContain(viewAll);
    await press("Long project");
    const runningOwner = create(SnapshotSchema, { ...owner, sessions: owner.sessions.map(task => task.sessionId === "sample-7"
      ? create(SessionSchema, { ...task, state: SessionState.RUNNING }) : task) });
    await render({ state: { ...state, owner: runningOwner } });
    expect(list().textContent).toContain("Sample 7");
    await act(async () => homeListProps.onScroll({ nativeEvent: { contentOffset: { y: 360 } } }));

    await press(viewAll);
    expect(list().textContent).toContain("Sample 6");
    expect(list().textContent).toContain("Sample 5");
    expect(list().textContent).not.toContain("Other active");
    expect(list().textContent).not.toContain("Finished P");
    expect(state.selectedId).toBe(current.sessionId);
    expect(runNavigation).not.toHaveBeenCalled();
    await act(async () => homeListProps.onScroll({ nativeEvent: { contentOffset: { y: 55 } } }));
    await press(message("home.filter.archived"));
    expect(list().textContent).toContain("Finished P");
    expect(list().textContent).not.toContain("Finished Q");
    await press(back);
    expect(button(message("home.filter.active")).getAttribute("aria-selected")).toBe("true");
    expect(list().textContent).toContain("Other active");
    await act(async () => {
      homeListProps.onLayout({ nativeEvent: { layout: { height: 400 } } });
      homeListProps.onContentSizeChange(350, 1_100);
    });
    expect(scrollHomeTo).toHaveBeenCalledExactlyOnceWith({ y: 360, animated: false });
    await press(viewAll);
    await render({ state: { ...state, activeProfileId: "different-pairing" } });
    expect(list().textContent).toContain("Other active");
    expect(host.querySelector(`button[aria-label="${back}"]`)).toBeNull();
  });

  it("retains manual project moves across activity, hidden slots and cold entry on the original pairing", async () => {
    const projectIds = ["alpha", "bravo", "charlie", "delta"] as const;
    const names = { alpha: "Alpha project", bravo: "Bravo project", charlie: "Charlie project", delta: "Delta project" };
    const owner = create(SnapshotSchema, { ...state.owner!, targets: projectIds.map(id => create(TargetSchema, {
      targetId: id, workspaceId: id, displayName: names[id], backendId: "backend", state: TargetState.ACTIVE
    })), workspaces: projectIds.map(id => create(WorkspaceDescriptorSchema, {
      targetId: id, workspaceId: id, displayName: names[id], serverPathDisplay: `/${id}`, kind: WorkspaceKind.USER_PROJECT
    })), sessions: projectIds.map((id, index) => create(SessionSchema, {
      sessionId: `task-${id}`, targetId: id, projectId: id, displayName: `Task ${id}`, backendId: "backend", state: SessionState.IDLE,
      lastActivityAt: create(TimestampSchema, { seconds: BigInt(200 - index) })
    })) });
    state = { ...state, owner };
    const preferences = new Map<string, string>();
    const storage = { getItem: async (key: string) => preferences.get(key) ?? null,
      setItem: async (key: string, value: string) => { preferences.set(key, value); } };
    const Home = ({ source }: { source: string }) => {
      const { view, change } = useMobileHomeViewPreference(source, storage);
      return createElement(SessionsScreen, { ...props, state, viewState: view, onViewStateChange: change });
    };
    const order = () => Array.from(host.querySelectorAll('[data-testid^="home-project-heading:"]')).map(
      row => row.querySelector("button")?.getAttribute("aria-label"));
    const open = () => press(message("home.display"));
    const close = () => press(message("common.close"));
    const handleFor = (name: string) => {
      const label = mobileMessage("en", "home.display.reorderProject", { name });
      const element = host.querySelector(`[aria-label="${label}"][data-pan-responder]`);
      expect(element).not.toBeNull();
      return panResponders[Number(element!.getAttribute("data-pan-responder"))]!;
    };
    await act(async () => root.render(createElement(Home, { key: "live", source: "original" })));
    expect(order()).toEqual([names.alpha, names.bravo, names.charlie, names.delta]);
    await open();
    await press(message("home.display.projectOrderManual"));
    await press(`${names.alpha} · /alpha`);
    await press(`${names.charlie} · /charlie`);
    await press(`${names.delta} · /delta`);
    await close();
    expect(order()).toEqual([names.alpha, names.charlie, names.delta]);
    homeHeaderBounds.set("home-project-heading:project:alpha", { top: 114, height: 44 });
    homeHeaderBounds.set("home-project-heading:project:charlie", { top: 212, height: 44 });
    homeHeaderBounds.set("home-project-heading:project:delta", { top: 426, height: 44 });
    const pan = handleFor(names.alpha);
    await act(async () => {
      pan.onPanResponderGrant!({}, { y0: 128 });
      await vi.advanceTimersByTimeAsync(150);
      pan.onPanResponderRelease!();
    });
    expect(order()).toEqual([names.alpha, names.charlie, names.delta]);
    await act(async () => {
      pan.onPanResponderGrant!({}, { y0: 128 });
      await vi.advanceTimersByTimeAsync(600);
      pan.onPanResponderMove!({}, { moveY: 272, dy: 144 });
    });
    expect(homeListProps.scrollEnabled).toBe(false);
    await act(async () => { pan.onPanResponderRelease!(); pan.onPanResponderRelease!(); });
    expect(homeListProps.scrollEnabled).toBe(true);
    expect(order()).toEqual([names.charlie, names.alpha, names.delta]);
    await open();
    await press(message("home.display.reset"));
    await close();
    expect(order()).toEqual([names.charlie, names.bravo, names.alpha, names.delta]);

    state = { ...state, owner: create(SnapshotSchema, { ...owner, sessions: owner.sessions.map(session => session.projectId === "alpha"
      ? create(SessionSchema, { ...session, lastActivityAt: create(TimestampSchema, { seconds: 500n }) }) : session) }) };
    await act(async () => root.render(createElement(Home, { key: "cold", source: "original" })));
    expect(order()).toEqual([names.charlie, names.bravo, names.alpha, names.delta]);
    const retired = handleFor(names.charlie);
    await act(async () => { retired.onPanResponderGrant!({}, { y0: 224 }); await vi.advanceTimersByTimeAsync(600); });
    state = { ...state, activeProfileId: "another-pairing" };
    await act(async () => root.render(createElement(Home, { key: "cold", source: "another" })));
    await act(async () => { retired.onPanResponderMove!({}, { moveY: 105 }); retired.onPanResponderRelease!(); });
    expect(order()).toEqual([names.alpha, names.bravo, names.charlie, names.delta]);
    expect(preferences.has("joko.mobile.home-display.v1.another")).toBe(false);
  });

  it("narrows only current Home search hits by exact project, Agent and activity without changing ordinary preferences or the RPC", async () => {
    const now = Date.UTC(2026, 10, 18, 17);
    vi.setSystemTime(now);
    const task = (id: string, name: string, projectId: string, backendId: string, age?: number) => create(SessionSchema, {
      sessionId: id, displayName: name, targetId: projectId, projectId, backendId, state: SessionState.IDLE, pinned: id === "old",
      ...(age === undefined ? {} : { lastActivityAt: { seconds: BigInt(now / 1_000 - age) } })
    });
    const owner = create(SnapshotSchema, { ...state.owner!,
      targets: ["east", "west"].map(targetId => create(TargetSchema, { targetId, workspaceId: "ws-" + targetId, displayName: "Twin", state: TargetState.ACTIVE })),
      workspaces: ["east", "west"].map(targetId => create(WorkspaceDescriptorSchema, { targetId, workspaceId: "ws-" + targetId,
        kind: WorkspaceKind.USER_PROJECT, serverPathDisplay: "/" + targetId })),
      backends: [create(BackendDescriptorSchema, { backendId: "codex", displayName: "Codex" }),
        create(BackendDescriptorSchema, { backendId: "pi", displayName: "Pi" })],
      sessions: [
        task("title", "Needle title", "east", "codex", 10), task("body", "Body hit", "east", "codex", 86_400),
        task("old", "Needle pinned", "east", "codex", 86_401), task("missing", "Needle unknown time", "east", "codex"),
        task("west", "Needle west", "west", "codex", 10), task("pi", "Needle Pi", "east", "pi", 10),
        task("unused", "Unmatched", "east", "codex", 10)
      ] });
    owner.workspaces.push(create(WorkspaceDescriptorSchema, { ...owner.workspaces[0]!, workspaceId: "isolated", serverPathDisplay: "/checkouts/east" }));
    const hit = { sessionId: "body", eventId: "original-message" };
    const ordinary = { ...DEFAULT_MOBILE_HOME_DISPLAY, backendId: "pi" };
    const rows = () => Array.from(host.querySelectorAll('[data-testid="home-list"] button[aria-label^="Open task "]'),
      item => item.getAttribute("aria-label")!.slice("Open task ".length));
    await render({ viewState: { ...viewState, display: ordinary }, state: { ...state, owner, homeSearchStatus: "ready",
      homeSearchQuery: "needle", homeSearchPoolCapped: true, homeSearchMatches: [hit, { sessionId: "not-granted" }] } });
    expect(rows()).toEqual(["Needle pinned", "Needle Pi"]);
    searchHome.mockClear();
    await type(message("home.search"), "needle");
    const allHits = rows();
    expect(allHits).toHaveLength(6);
    await press(message("home.searchFilters"));
    expect(host.textContent).not.toContain(message("home.display.projectOrder"));
    expect(host.textContent).not.toContain("/checkouts/east");
    expect(host.querySelectorAll('[aria-label="Twin · /east"]')).toHaveLength(1);
    await press("Twin · /east");
    await press("Codex");
    await press(message("home.display.activity.1d"));
    await press(message("common.close"));
    expect(rows()).toEqual(["Needle title", "Body hit"]);
    expect(host.textContent).toContain(message("home.searchPartial"));
    await act(async () => vi.advanceTimersByTimeAsync(180));
    await press("Open task Body hit");
    expect(runNavigation).toHaveBeenCalledExactlyOnceWith({ kind: "session", sessionId: "body", searchMatch: hit });
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(rows()).toEqual(["Needle title"]);
    await press(message("home.searchFilters") + " (3)");
    await press(message("home.display.reset"));
    expect(rows()).toEqual(allHits);
    await press("Codex");
    await press(message("common.close"));
    expect(searchHome).toHaveBeenCalledExactlyOnceWith("needle", "active");
    const retiredOpen = nativePresses.get(button(message("home.searchFilters") + " (1)"))!;
    await press(message("conversationSearch.clear"));
    await act(async () => retiredOpen());
    expect(rows()).toEqual(["Needle pinned", "Needle Pi"]);
    expect(viewState.display).toEqual(ordinary);
    await type(message("home.search"), "needle");
    expect(host.textContent).not.toContain(message("home.display.reset"));
    expect(rows()).toEqual(allHits);
  });

  it("does not resolve missing projects as Dialogue or retain a search sheet across pairings and stale results", async () => {
    const owner = create(SnapshotSchema, { ...state.owner!,
      targets: [create(TargetSchema, { targetId: "chat", workspaceId: "chat", displayName: "Chat", state: TargetState.ACTIVE })],
      workspaces: [create(WorkspaceDescriptorSchema, { workspaceId: "chat", targetId: "chat", kind: WorkspaceKind.MANAGED_DIALOGUE })],
      backends: [create(BackendDescriptorSchema, { backendId: "codex", displayName: "Codex" })],
      sessions: [
        create(SessionSchema, { sessionId: "chat", targetId: "chat", backendId: "codex", displayName: "Needle chat" }),
        create(SessionSchema, { sessionId: "unknown", targetId: "gone", projectId: "gone", backendId: "codex", displayName: "Needle unresolved" }),
        create(SessionSchema, { sessionId: "body", targetId: "chat", backendId: "codex", displayName: "Earlier result" })
      ] });
    const result = { sessionId: "body", eventId: "old-message" };
    await render({ state: { ...state, owner, homeSearchQuery: "needle", homeSearchStatus: "ready", homeSearchMatches: [result] } });
    await type(message("home.search"), "needle");
    await press(message("home.searchFilters"));
    await press(message("home.section.dialogue"));
    await press("Codex");
    await press(message("common.close"));
    expect(host.textContent).not.toContain("Needle unresolved");
    expect(button("Open task Earlier result")).toBeDefined();
    await type(message("home.search"), "Needle chat");
    expect(host.textContent).not.toContain("Earlier result");
    await render({ state: { ...state, owner: create(SnapshotSchema, { ...owner, backends: [] }) } });
    expect(host.querySelector('[data-testid="home-list"] button')).toBeNull();
    const retiredOpen = nativePresses.get(button(message("home.searchFilters") + " (2)"))!;
    await press(message("home.searchFilters") + " (2)");
    const retiredReset = nativePresses.get(button(message("home.display.reset")))!;
    await render({ state: { ...state, activeProfileId: "other-pairing", owner, homeSearchStatus: "idle", homeSearchMatches: [] } });
    expect(host.textContent).not.toContain(message("home.display.reset"));
    expect(button(message("home.searchFilters"))).toBeDefined();
    await type(message("home.search"), "needle");
    expect(button("Open task Needle unresolved")).toBeDefined();
    expect(host.textContent).not.toContain("Earlier result");
    await press(message("home.searchFilters"));
    await press(message("home.section.dialogue"));
    await press(message("common.close"));
    await act(async () => { retiredOpen(); retiredReset(); });
    expect(button(message("home.searchFilters") + " (1)")).toBeDefined();
    expect(host.textContent).not.toContain("Needle unresolved");
    expect(runNavigation).not.toHaveBeenCalled();
  });

  it("sorts Home search by relevance or either activity direction and restores the ordinary list on clear", async () => {
    const owner = create(SnapshotSchema, { ...state.owner!,
      workspaces: [create(WorkspaceDescriptorSchema, { workspaceId: "project-workspace", targetId: "project", displayName: "Project", kind: WorkspaceKind.USER_PROJECT })],
      sessions: [
        create(SessionSchema, { sessionId: "title", targetId: "project", projectId: "project", backendId: "backend", displayName: "Needle title", state: SessionState.IDLE,
          lastActivityAt: create(TimestampSchema, { seconds: 10n }) }),
        create(SessionSchema, { sessionId: "body", targetId: "project", projectId: "project", backendId: "backend", displayName: "Newer task", state: SessionState.IDLE,
          lastActivityAt: create(TimestampSchema, { seconds: 20n }) })
      ] });
    const order = () => Array.from(host.querySelectorAll('[data-testid="home-list"] button[aria-label^="Open task "]'))
      .map(row => row.getAttribute("aria-label"));
    await render({ state: { ...state, owner, detail: owner, homeSearchStatus: "ready",
      homeSearchQuery: "needle", homeSearchMatches: [{ sessionId: "body", eventId: "body-message" }] } });
    await type(message("home.search"), "needle");
    await act(async () => vi.advanceTimersByTimeAsync(180));
    expect(searchHome).toHaveBeenLastCalledWith("needle", "active");
    expect(order()).toEqual(["Open task Needle title", "Open task Newer task"]);
    expect(button(message("home.searchSort.relevance")).getAttribute("aria-selected")).toBe("true");
    await press(message("home.searchSort.activityDesc"));
    expect(order()).toEqual(["Open task Newer task", "Open task Needle title"]);
    await press(message("home.searchSort.activityAsc"));
    expect(order()).toEqual(["Open task Needle title", "Open task Newer task"]);
    expect(button(message("home.searchSort.activityAsc")).getAttribute("aria-selected")).toBe("true");

    await type(message("home.search"), "");
    expect(searchHome).toHaveBeenLastCalledWith("", "active");
    expect(order()).toEqual(["Open task Newer task", "Open task Needle title"]);
    expect(host.textContent).not.toContain(message("home.searchSort.activityAsc"));
  });

  it("hands a body-only Home result to the selected task and opens title-only results normally", async () => {
    const match = { sessionId: "other", eventId: "matching-message" };
    await render({ state: { ...state, homeSearchQuery: "needle", homeSearchStatus: "ready", homeSearchMatches: [match] },
      runNavigation: undefined, host: "home" });
    await type(message("home.search"), "needle");
    await press("Open task Beta");
    expect(select).toHaveBeenLastCalledWith("other");
    expect(onSelect).toHaveBeenLastCalledWith(match);

    await type(message("home.search"), "Alpha");
    await press("Open task Alpha");
    expect(select).toHaveBeenLastCalledWith("current");
    expect(onSelect).toHaveBeenLastCalledWith(undefined);
  });

  it("opens a Home result from a saved preview without creating a message anchor", async () => {
    await render({ state: { ...state, homeSearchQuery: "preview", homeSearchStatus: "ready", homeSearchMatches: [{ sessionId: "other" }] },
      runNavigation: undefined, host: "home" });
    await type(message("home.search"), "preview");
    await press("Open task Beta");
    expect(select).toHaveBeenLastCalledWith("other");
    expect(onSelect).toHaveBeenLastCalledWith(undefined);
  });

  it("shows a pending first search and retains a ready body result across an equivalent owner snapshot", async () => {
    await render();
    searchHome.mockClear();
    await type(message("home.search"), "needle");
    expect(host.querySelector(`div[aria-label="${message("home.search")}"]`)).not.toBeNull();
    expect(host.textContent).not.toContain(message("home.empty.search"));
    expect(searchHome).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(180));
    expect(searchHome).toHaveBeenCalledExactlyOnceWith("needle", "active");

    await render({ state: { ...state, homeSearchQuery: "needle", homeSearchStatus: "ready",
      homeSearchMatches: [{ sessionId: "other", eventId: "matching-message" }] } });
    expect(button("Open task Beta")).toBeDefined();
    searchHome.mockClear();
    const owner = create(SnapshotSchema, { ...state.owner!, snapshotId: "fresh-snapshot-same-revision" });
    await render({ state: { ...state, owner } });
    await act(async () => vi.advanceTimersByTimeAsync(180));
    expect(button("Open task Beta")).toBeDefined();
    expect(searchHome).not.toHaveBeenCalled();
  });

  it("hides partial-results disclosure while searching, shows it once settled when poolCapped, and clears via the clear button", async () => {
    await render();
    searchHome.mockClear();
    expect(host.querySelector(`button[aria-label="${message("conversationSearch.clear")}"]`)).toBeNull();
    expect(host.textContent).not.toContain(message("home.searchPartial"));

    await type(message("home.search"), "+ alpha beta");
    expect(host.querySelector(`button[aria-label="${message("conversationSearch.clear")}"]`)).not.toBeNull();
    // Hidden while debouncing / searching even if a stale or in-flight state had homeSearchPoolCapped.
    await render({ state: { ...state, homeSearchQuery: "+ alpha beta", homeSearchStatus: "searching", homeSearchPoolCapped: true } });
    expect(host.textContent).not.toContain(message("home.searchPartial"));

    await act(async () => vi.advanceTimersByTimeAsync(180));
    expect(searchHome).toHaveBeenCalledWith("+ alpha beta", "active");

    await render({
      state: {
        ...state,
        homeSearchQuery: "+ alpha beta",
        homeSearchStatus: "ready",
        homeSearchPoolCapped: true,
        homeSearchMatches: [{ sessionId: "other", eventId: "matching-message" }]
      }
    });
    expect(host.textContent).toContain(message("home.searchPartial"));

    await render({
      state: {
        ...state,
        homeSearchQuery: "+ alpha beta",
        homeSearchStatus: "ready",
        homeSearchPoolCapped: false,
        homeSearchMatches: [{ sessionId: "other", eventId: "matching-message" }]
      }
    });
    expect(host.textContent).not.toContain(message("home.searchPartial"));

    await render({
      state: {
        ...state,
        homeSearchQuery: "+ alpha beta",
        homeSearchStatus: "ready",
        homeSearchPoolCapped: true,
        homeSearchMatches: [{ sessionId: "other", eventId: "matching-message" }]
      }
    });
    expect(host.textContent).toContain(message("home.searchPartial"));

    await press(message("conversationSearch.clear"));
    expect(viewState.search).toBe("");
    expect(host.querySelector(`button[aria-label="${message("conversationSearch.clear")}"]`)).toBeNull();
    expect(host.textContent).not.toContain(message("home.searchPartial"));
  });

  it("short-circuits empty explicit queries immediately and routes body-only explicit matches past matching project names", async () => {
    const owner = create(SnapshotSchema, {
      ...state.owner!,
      targets: [create(TargetSchema, { targetId: "project", workspaceId: "project-workspace", backendId: "backend", displayName: "Joko source", state: TargetState.ACTIVE })],
      workspaces: [create(WorkspaceDescriptorSchema, { workspaceId: "project-workspace", targetId: "project", displayName: "Joko source", kind: WorkspaceKind.USER_PROJECT })],
      sessions: [
        create(SessionSchema, { sessionId: "body", targetId: "project", projectId: "project", backendId: "backend", displayName: "Unrelated title", state: SessionState.IDLE })
      ]
    });
    const match = { sessionId: "body", eventId: "explicit-body-event" };
    await render({ state: { ...state, owner, detail: owner }, runNavigation: undefined, host: "home" });
    searchHome.mockClear();

    await type(message("home.search"), "+");
    expect(searchHome).toHaveBeenCalledExactlyOnceWith("+", "active");

    await render({
      state: {
        ...state,
        owner,
        detail: owner,
        homeSearchQuery: '"Joko source"',
        homeSearchStatus: "ready",
        homeSearchMatches: [match]
      },
      runNavigation: undefined,
      host: "home"
    });
    await type(message("home.search"), '"Joko source"');
    await press("Open task Unrelated title");
    expect(select).toHaveBeenLastCalledWith("body");
    expect(onSelect).toHaveBeenLastCalledWith(match);
  });

  it("reopens Home with the saved archive filter and the current node's task list", async () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: vi.fn(async (key: string) => values.get(key) ?? null),
      setItem: vi.fn(async (key: string, value: string) => { values.set(key, value); })
    };
    const Home = ({ source }: { source: string }) => {
      const { view, change } = useMobileHomeViewPreference(source, storage);
      return createElement(SessionsScreen, { ...props, state, viewState: view, onViewStateChange: change });
    };
    await act(async () => root.render(createElement(Home, { key: "before", source: "original-pairing" })));
    await press(message("home.filter.archived"));
    expect(host.textContent).toContain("Past");
    await type(message("home.search"), "old search");
    expect(storage.setItem).toHaveBeenCalledExactlyOnceWith(expect.any(String), "archived");

    const owner = state.owner!;
    state = { ...state, owner: create(SnapshotSchema, { ...owner, revision: create(RevisionSchema, { value: 2n }), sessions: [
      ...owner.sessions.map(session => session.sessionId === "archived" ? create(SessionSchema, { ...session, archived: false }) : session),
      create(SessionSchema, { sessionId: "still-archived", targetId: "project", backendId: "backend", displayName: "Still archived", archived: true, state: SessionState.IDLE })
    ] }) };
    await act(async () => root.render(createElement(Home, { key: "cold", source: "original-pairing" })));
    expect(button(message("home.filter.archived")).getAttribute("aria-selected")).toBe("true");
    expect(host.querySelector<HTMLInputElement>(`input[aria-label="${message("home.search")}"]`)?.value).toBe("");
    expect(host.textContent).toContain("Still archived");
    expect(host.textContent).not.toContain("Past");

    await act(async () => root.render(createElement(Home, { key: "cold", source: "another-pairing" })));
    expect(button(message("home.filter.active")).getAttribute("aria-selected")).toBe("true");
  });

  it("lets the user open the adopted cached task during busy startup", async () => {
    cachedConnectingTaskId = "other";
    await render({ state: { ...state, status: "connecting", busy: true, offlineSnapshotAt: 500 } });
    const alpha = button(mobileMessage("en", "home.openTask", { name: "Alpha" }));
    const beta = button(mobileMessage("en", "home.openTask", { name: "Beta" }));
    expect(alpha.disabled).toBe(true);
    expect(beta.disabled).toBe(false);
    await act(async () => beta.click());
    expect(runNavigation).toHaveBeenCalledExactlyOnceWith({ kind: "session", sessionId: "other" });
  });

  it("hands row, new task, share and menu intents to the host before any navigation effect", async () => {
    await render({ incomingShare: { supported: true, busy: false, batch: { batchId: "share", orderKey: "1",
      createdAtUnixMs: 1, status: "ready", overflowCount: 0, items: [] } } });
    await press(mobileMessage("en", "home.openTask", { name: "Beta" }));
    await press(message("common.new")); await press(message("incoming.open")); await press(message("home.openMenu"));
    expect(runNavigation.mock.calls.map(call => call[0])).toEqual([{ kind: "session", sessionId: "other" },
      { kind: "new-task" }, { kind: "incoming-share" }, { kind: "menu" }]);
    for (const effect of [select, onSelect, onNew, onOpenShare, onMenu]) expect(effect).not.toHaveBeenCalled();
  });

  it("retains original Home options, copy feedback and unknown receipt controls in the embedded host", async () => {
    state = { ...state, saved: [{ profileId: "profile", origin: "https://node.example", serverId: "node",
      connectionId: homeConnectionId, deviceId: "phone", displayName: "Node", credentialState: "available",
      automatic: false, pendingOperations: [] }] };
    await render({ state: { ...state, pending: [{ operationId: "pin-receipt", kind: "pin", state: "unknown",
      connectionId: homeConnectionId, sessionId: "current" }] } });
    expect(host.textContent).toContain("pin-receipt"); await press(message("receipt.check"));
    expect(reconcile).toHaveBeenCalledOnce();
    await option(message("common.unpin"));
    expect(setSessionPinned).toHaveBeenCalledExactlyOnceWith("current", false, expect.any(Function));
    expect(playTaskFeedback).not.toHaveBeenCalled();
    const confirmPin = setSessionPinned.mock.calls[0]![2]!;
    confirmPin();
    confirmPin();
    expect(playTaskFeedback).toHaveBeenCalledExactlyOnceWith("selection");
    await option(message("common.archive"));
    expect(prepareSessionArchive).toHaveBeenCalledExactlyOnceWith("current");
    expect(setSessionArchived).toHaveBeenCalledExactlyOnceWith("current", true, archiveConfirmation);
    expect(playTaskFeedback.mock.calls).toEqual([["selection"], ["commit"]]);
    await option(message("common.rename"));
    await type(message("home.taskName"), "Renamed"); await press(message("common.rename"));
    expect(renameSession).toHaveBeenCalledExactlyOnceWith("current", "Renamed");
    await option(message("actions.copyTaskLink"));
    expect(writeClipboard).toHaveBeenCalledExactlyOnceWith("joko://task/current?server=node");
    expect(host.textContent).toContain(message("actions.taskLinkCopied"));
    expect(runNavigation).not.toHaveBeenCalled(); expect(select).not.toHaveBeenCalled();
  });

  it("ignores a confirmed Home pin after switching connections", async () => {
    await render();
    await option(message("common.unpin"));
    const confirmPin = setSessionPinned.mock.calls[0]![2]!;
    await render({ state: { ...state, activeProfileId: "another-profile" } });
    confirmPin();
    expect(playTaskFeedback).not.toHaveBeenCalled();
  });

  it("keeps offline Home read-only and restores its original controls on reconnect", async () => {
    await render({ state: { ...state, status: "offline", offlineSnapshotAt: 1 } });
    await press(mobileMessage("en", "home.optionsFor", { name: "Alpha" }));
    expect(button(message("common.rename")).disabled).toBe(true);
    expect(button(message("common.unpin")).disabled).toBe(true);
    expect(button(message("common.archive")).disabled).toBe(true);
    expect(prepareSessionArchive).not.toHaveBeenCalled();
    expect(button(message("actions.copyTaskLink")).disabled).toBe(false);
    expect(button(message("common.new")).disabled).toBe(true);
    await press(message("common.cancel")); await press(message("common.retry"));
    expect(refresh).toHaveBeenCalledOnce();
    await render({ state: { ...state, status: "connected" } });
    await option(message("common.archive"));
    expect(prepareSessionArchive).toHaveBeenCalledExactlyOnceWith("current");
    expect(setSessionArchived).toHaveBeenCalledExactlyOnceWith("current", true, archiveConfirmation);
  });

  it("opens the original tag operation recovery from Home without selecting a task", async () => {
    await render({ currentSessionId: undefined, state: { ...state, selectedId: undefined, detail: undefined,
      pending: [{ operationId: "original-tag-receipt", kind: "task-tag", state: "unknown", connectionId: homeConnectionId, sessionId: "other" }] } });
    expect(host.textContent).toContain("original-tag-receipt");
    await press(message("receipt.check"));
    expect(reconcile).toHaveBeenCalledOnce();
    await press(message("receipt.verify"));
    const confirm = (alert.mock.calls.at(-1)?.[2] as { text: string; onPress?: () => void }[])
      .find(action => action.text === message("receipt.verify"))?.onPress;
    expect(confirm).toBeDefined();
    expect(dismissUnconfirmed).not.toHaveBeenCalled();
    await act(async () => confirm!());
    expect(dismissUnconfirmed).toHaveBeenCalledExactlyOnceWith("original-tag-receipt");
    expect(select).not.toHaveBeenCalled();
    expect(runNavigation).not.toHaveBeenCalled();
  });

  it("retires debounced reads on unmount and does not read or navigate while hidden", async () => {
    await render({ viewState: { search: "Beta", statusFilter: "active" } });
    await act(async () => root.unmount()); root = createRoot(host);
    await act(async () => vi.advanceTimersByTimeAsync(180));
    expect(searchHome).not.toHaveBeenCalled();
    await render({ foreground: false, viewState: { search: "", statusFilter: "active" } });
    await press(mobileMessage("en", "home.openTask", { name: "Beta" }));
    await press(message("common.new")); await press(message("home.openMenu"));
    await act(async () => vi.advanceTimersByTimeAsync(180));
    expect(searchHome).not.toHaveBeenCalled(); expect(runNavigation).not.toHaveBeenCalled(); expect(select).not.toHaveBeenCalled();
    await render({ foreground: true }); expect(searchHome).toHaveBeenCalledExactlyOnceWith("", "active");
  });
});

describe("actual Task Home navigation composition", () => {
  it("retries a closed draft after an outage and retires the timer on opening the editor", async () => {
    const pending = async () => true;
    replayPairedNewTaskDraft.mockImplementationOnce(pending).mockImplementationOnce(pending);
    await act(async () => root.render(createElement(App)));
    await act(async () => { await vi.advanceTimersByTimeAsync(999); });
    expect(replayPairedNewTaskDraft).toHaveBeenCalledOnce();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(replayPairedNewTaskDraft).toHaveBeenCalledTimes(2);
    await press(message("common.new"));
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(replayPairedNewTaskDraft).toHaveBeenCalledTimes(2);
    expect(replayPairedNewTaskDraft.mock.calls[1]![0].aborted).toBe(true);
  });

  it("releases new-task draft replay while its editor is open and resumes it after returning Home", async () => {
    await act(async () => root.render(createElement(App)));
    expect(replayPairedNewTaskDraft).toHaveBeenCalledOnce();
    const first = replayPairedNewTaskDraft.mock.calls[0]![0];
    expect(first.aborted).toBe(false);

    await press(message("common.new"));
    expect(first.aborted).toBe(true);
    expect(replayPairedNewTaskDraft).toHaveBeenCalledOnce();

    await press(mobileMessage("en", "common.backTo", { label: message("common.tasks") }));
    expect(host.querySelector('[data-testid="home-list"]')).not.toBeNull();
    expect(replayPairedNewTaskDraft).toHaveBeenCalledTimes(2);
    expect(replayPairedNewTaskDraft.mock.calls[1]![0].aborted).toBe(false);
  });

  it("saves the original draft before following a read group reply and keeps a failed save on the task", async () => {
    const url = "joko://partner-group/network%3Ajoin%3Aroom?server=node&message=reply&sequence=301&thread=thread";
    state = { ...state, node: { serverId: "node", displayName: "Node", version: "1", apiVersion: "v1", health: 1, pairingEnabled: true },
      saved: [{ profileId: "profile", origin: "http://localhost:4318", serverId: "node", connectionId: homeConnectionId,
        deviceId: "phone", displayName: "Node", credentialState: "available", automatic: false, pendingOperations: [] }] };
    const room = create(PartnerNetworkRoomSchema, { id: "room", joinId: "join", selfId: "me", hostServerId: "host", name: "Team",
      state: "active", availability: "available", latestSequence: 301n, readSequence: 301n, revision: 1n,
      members: [{ id: "me", kind: "human", state: "joined" }] });
    const reply = { id: "reply", sequence: 301n, threadRootId: "thread", authorId: "me", text: "My original reply" };
    const thread = { id: "thread", sequence: 27n, threadRootId: "", text: "Project room" };
    const get = vi.fn(async (request: { history?: unknown; afterSequence?: bigint }) => create(GetPartnerNetworkResponseSchema,
      { snapshot: request.history ? { room, history: { anchorSequence: 301n, threadRoot: thread, entries: [{ message: reply }] } }
        : { room, readingAfterSequence: request.afterSequence, messages: [thread, reply] } }));
    const list = vi.fn(async () => ({ rooms: [room] }));
    client.partnerNetworkApi.mockReturnValue({ ownerKey: "profile", listPartnerNetwork: list,
      getPartnerNetwork: get } as unknown as import("./mobile-partner-network").MobilePartnerNetworkApi);
    onTestFinished(() => { client.partnerNetworkApi.mockReset(); });
    select.mockImplementation(async sessionId => {
      state = { ...state, selectedId: sessionId, detail: create(SnapshotSchema, { ...state.owner!, timeline: [
        create(EventSchema, { eventId: "event", identity: { sessionId }, cursor: { generation: 1n, sequence: 1n }, payload: { kind: {
          case: "messageCompleted", value: { messageId: "sent", role: MessageRole.ASSISTANT,
            blocks: [{ content: { case: "text", value: url } }] } } } })
      ] }) };
    });
    await act(async () => root.render(createElement(App)));
    await press("Open task Alpha");
    const follow = () => press("Follow " + message("markdown.messageLink"));
    let active = true;
    let finish!: () => void;
    draftFlush.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    let pending!: boolean | Promise<boolean>;
    await act(async () => {
      pending = navigateAppLink("current", url, { kind: "groupMessage", link: { serverId: "node", groupId: "network:join:room",
        position: { messageId: "reply", sequence: 301n, threadRootId: "thread" } } }, () => active);
    });
    expect(pending).toBeInstanceOf(Promise);
    active = false;
    await act(async () => { finish(); expect(await pending).toBe(false); });
    expect(get).not.toHaveBeenCalled();
    draftFlush.mockClear().mockRejectedValueOnce(new Error("Draft storage failed"));
    await follow();
    expect(draftFlush).toHaveBeenCalledWith(expect.objectContaining({ profileId: "profile", sessionId: "current" }));
    expect(host.textContent).toContain("Draft storage failed");
    expect(get).not.toHaveBeenCalled();
    let release!: () => void;
    draftFlush.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    newTaskFlush.mockClear();
    await follow();
    expect(get).not.toHaveBeenCalled();
    await act(async () => release());
    expect(newTaskFlush.mock.invocationCallOrder[0]).toBeLessThan(get.mock.invocationCallOrder[0]!);
    expect(get).toHaveBeenCalledWith({ roomId: "room", joinId: "join", history: { selection: { case: "window",
      value: { aroundMessageId: "reply", threadRootId: "thread", limit: 1 } } } }, expect.anything());
    expect(get).toHaveBeenCalledWith(expect.objectContaining({ threadRootId: "thread", afterSequence: 300n }), expect.anything());
    expect(host.textContent).toContain("My original reply");
    expect(connectSaved).not.toHaveBeenCalled();
  });

  it("returns through nested body links after flushing each draft and retires the path on Home", async () => {
    const owner = create(SnapshotSchema, { ...state.owner!, sessions: [...state.owner!.sessions,
      create(SessionSchema, { sessionId: "third", targetId: "dialogue", backendId: "backend", displayName: "Gamma", state: SessionState.IDLE })] });
    state = { ...state, owner, node: { serverId: "node", displayName: "Node", version: "1", apiVersion: "v1", health: 1, pairingEnabled: true },
      saved: [{ profileId: "profile", origin: "http://localhost:4318", serverId: "node", connectionId: homeConnectionId,
        deviceId: "phone", displayName: "Node", credentialState: "available", automatic: false, pendingOperations: [] }] };
    select.mockImplementation(async sessionId => {
      const timeline = !sessionId || sessionId === "third" ? [] : [create(EventSchema, { eventId: "sent-" + sessionId,
        identity: { sessionId }, cursor: { generation: 1n, sequence: 10n }, payload: { kind: { case: "messageCompleted",
          value: { messageId: "message-" + sessionId, role: MessageRole.ASSISTANT,
            blocks: [{ content: { case: "text", value: "joko://task/" + (sessionId === "current" ? "other" : "third") + "?server=node" } }] } } } })];
      state = { ...state, selectedId: sessionId, detail: create(SnapshotSchema, { ...owner, timeline }) };
    });
    await act(async () => root.render(createElement(App)));
    await press("Open task Alpha");
    draftFlush.mockClear();
    await press("Follow Beta");
    expect(state.selectedId).toBe("other");
    expect(draftFlush).toHaveBeenCalledWith(expect.objectContaining({ profileId: "profile", sessionId: "current" }));
    expect(headerProps?.navigationLabel).toBe("Back to previous task");
    await press("Follow Gamma");
    expect(state.selectedId).toBe("third");
    await press("Task back");
    expect(state.selectedId).toBe("other");
    await press("Task back");
    expect(state.selectedId).toBe("current");
    expect(select.mock.calls.map(args => args[0])).toEqual(["current", "other", "third", "other", "current"]);
    await press("Task back");
    expect(host.querySelector('[data-testid="home-list"]')).not.toBeNull();
    await press("Open task Beta");
    expect(headerProps?.navigationLabel).toBe(mobileMessage("en", "common.backTo", { label: message("common.tasks") }));
    expect(connectSaved).not.toHaveBeenCalled();
  });

  it("restores the original visible message offset on a normal Home reopen without highlighting it", async () => {
    const readingPosition = { sessionId: "current", messageId: "read-message", eventId: "read-event", viewOffset: -31 };
    const reply = create(EventSchema, { eventId: readingPosition.eventId, identity: { sessionId: "current", runId: "read-run" },
      cursor: { generation: 1n, sequence: 10n }, payload: { kind: { case: "messageCompleted", value: {
        messageId: readingPosition.messageId, role: MessageRole.ASSISTANT,
        blocks: [{ content: { case: "text", value: "Original reading message" } }]
      } } } });
    state = { ...state, detail: create(SnapshotSchema, { ...state.detail!, timeline: [reply] }), saved: [{
      profileId: "profile", origin: "http://localhost:4318", serverId: "node", connectionId: homeConnectionId,
      deviceId: "phone", displayName: "Node", credentialState: "available", automatic: false, pendingOperations: []
    }] };
    taskReadingPosition.mockReturnValueOnce(undefined).mockReturnValueOnce(readingPosition);
    restoreTaskReadingPosition.mockResolvedValue(true);
    await act(async () => root.render(createElement(App)));
    await press("Open task Alpha");
    expect(host.querySelector('[data-testid="task-header"]')).not.toBeNull();
    expect(restoreTaskReadingPosition).not.toHaveBeenCalled();
    await press("Task back");
    expect(host.querySelector('[data-testid="home-list"]')).not.toBeNull();
    await press("Open task Alpha");
    await act(async () => { vi.advanceTimersToNextFrame(); });
    expect(restoreTaskReadingPosition).toHaveBeenCalledExactlyOnceWith(readingPosition, expect.any(AbortSignal));
    expect(scrollToIndex).toHaveBeenCalledExactlyOnceWith({ index: 0, animated: false, viewPosition: 0, viewOffset: -31 });
    expect(Array.from(host.querySelectorAll('[aria-live="polite"]')).some(row => row.textContent?.includes("Original reading message"))).toBe(false);
  });

  it("applies only the adopted Android preference to native controls and releases the override for System", async () => {
    themeSnapshot = { preference: "system", status: "loading", saving: false };
    await act(async () => root.render(createElement(App)));
    expect(setNativeColorScheme).not.toHaveBeenCalled();
    const publish = (next: MobileThemePreferenceState) => act(async () => {
      themeSnapshot = next;
      themeListeners.forEach(listener => listener());
    });
    await publish({ preference: "dark", status: "ready", saving: false });
    await publish({ preference: "dark", status: "ready", saving: true });
    await publish({ preference: "dark", status: "ready", saving: false, error: "Storage failed" });
    await publish({ preference: "light", status: "ready", saving: false });
    await publish({ preference: "system", status: "ready", saving: false });
    expect(setNativeColorScheme.mock.calls).toEqual([["dark"], ["light"], ["unspecified"]]);
  });

  it.each([true, false])("keeps late missing-message recovery on its original Task screen (back=%s)", async leave => {
    state = { ...state, saved: [{ profileId: "profile", origin: "https://node.example", serverId: "node",
      connectionId: homeConnectionId, deviceId: "phone", displayName: "Node", credentialState: "available",
      automatic: false, pendingOperations: [] }] };
    let rejectAnchor!: (error: Error) => void;
    around.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectAnchor = reject; }));
    await act(async () => root.render(createElement(App)));
    expect(host.querySelector('[data-testid="home-list"]')).not.toBeNull();
    await act(async () => {
      expect(linkListener).toBeDefined();
      linkListener!({ url: buildMobileMessageDeepLink("current", "removed-message", "removed-event") });
    });
    expect(around).toHaveBeenCalledExactlyOnceWith("removed-event", expect.any(AbortSignal), { allowNewer: true });
    expect(host.querySelector('[data-testid="task-header"]')).not.toBeNull();
    if (leave) await press("Task back");

    expect(around.mock.calls[0]?.[1]?.aborted).toBe(leave);
    await act(async () => rejectAnchor(new Error("The requested anchor is no longer visible.")));
    expect(host.querySelector('[data-testid="task-header"]') !== null).toBe(!leave);
    expect(host.textContent?.includes("message-unavailable")).toBe(!leave);
    expect(latest).toHaveBeenCalledTimes(leave ? 0 : 1);
    if (leave) expect(host.querySelector('[data-testid="home-list"]')).not.toBeNull();
  });

  it("locates the selected body event in the already-open wide task without selecting or flushing it again", async () => {
    dimensions = { ...dimensions, width: 900, height: 700 };
    const match = { sessionId: "current", eventId: "matching-event" };
    const events = ["Unrelated reply", "Original needle reply"].map((text, index) => create(EventSchema, {
      eventId: index === 0 ? "different-event" : match.eventId, identity: { sessionId: "current", runId: `search-run-${index}` },
      cursor: { generation: 1n, sequence: BigInt(index + 1) }, payload: { kind: { case: "messageCompleted", value: {
        messageId: `search-message-${index}`, role: MessageRole.ASSISTANT, blocks: [{ content: { case: "text", value: text } }]
      } } }
    }));
    viewState = { search: "needle", statusFilter: "active" };
    state = { ...state, homeSearchQuery: "needle", homeSearchStatus: "ready", homeSearchMatches: [match],
      detail: create(SnapshotSchema, { ...state.detail!, timeline: events }) };
    await renderTask();
    await press("Open task Alpha");
    expect(onNavigated).toHaveBeenCalledExactlyOnceWith(match);
    expect(select).not.toHaveBeenCalled();
    expect(draftFlush).not.toHaveBeenCalled();
    const focus = projectMobileHomeSearchMessageFocus(state, match, -1);
    expect(focus).toEqual({ requestId: -1, sessionId: "current", messageId: "search-message-1", messageEventId: match.eventId });
    await renderTask({ messageFocus: focus });
    await act(async () => { vi.advanceTimersToNextFrame(); });
    expect(scrollToIndex).toHaveBeenCalledWith({ index: 1, animated: false, viewPosition: 0, viewOffset: 16 });
    const focused = Array.from(host.querySelectorAll('[aria-live="polite"]')).find(row => row.textContent?.includes("Original needle reply"));
    expect(focused).toBeDefined();
    expect(focused!.getAttribute("data-native-style")).toContain('"borderWidth":2');
    expect(projectMobileHomeSearchMessageFocus(state, { ...match, eventId: "retired-event" }, -2)).toBeUndefined();
  });

  it("opens the exact collapsed plan when searching its completed step", async () => {
    const completedStep = "Verify the archived checksum";
    const plan = create(EventSchema, { eventId: "plan-search-event", identity: { sessionId: "current", runId: "plan-run", generation: 7n },
      cursor: { generation: 1n, sequence: 5n }, payload: { kind: { case: "toolCallStarted", value: { toolCall: {
        toolCallId: "plan-search-tool", toolId: "update_plan", sessionId: "current", runId: "plan-run", state: ToolCallState.RUNNING,
        arguments: [{ fieldPath: "$", value: { case: "text", value: JSON.stringify({ plan: [
          { step: completedStep, status: "completed" }, { step: "Review current output", status: "in_progress" }
        ] }).replace("archived checksum", "archived\\u0020checksum") } }]
      } } } } });
    state = { ...state, detail: create(SnapshotSchema, { ...state.detail!, timeline: [plan],
      sessions: state.detail!.sessions.map(session => session.sessionId === "current"
        ? create(SessionSchema, { ...session, nativeBinding: create(NativeSessionBindingSchema, { runtimeGeneration: 7n }) }) : session) }) };
    await renderTask();
    expect(host.textContent).toContain(completedStep);
    await press("Collapse plan");
    expect(host.textContent).not.toContain(completedStep);
    expect(host.textContent).toContain("Review current output");

    await act(async () => headerProps.actions.find(action => action.id === "search")!.onPress());
    await type(message("conversationSearch.placeholder"), "archived checksum");
    expect(host.textContent).toContain("1 / 1");
    expect(host.textContent).toContain(completedStep);
    expect(button("Collapse plan")).toBeDefined();
  });

  it.each(["connected", "offline"] as const)("adds the exact visible message to its original local draft while %s", async status => {
    const completion = create(EventSchema, { eventId: "reference-completion", identity: { sessionId: "current", runId: "run", backendId: "backend" },
      cursor: { generation: 1n, sequence: 5n }, payload: { kind: { case: "messageCompleted", value: {
        messageId: "reference-message", role: MessageRole.ASSISTANT, blocks: [{ content: { case: "text", value: "Original reply" } }]
      } } } });
    state = { ...state, status, detail: create(SnapshotSchema, { ...state.detail!, timeline: [completion] }) };
    await renderTask();
    await press(mobileMessage("en", "task.moreFor", { name: "Assistant" }));
    expect(messageActionsProps?.visible).toBe(true);
    expect(messageActionsProps?.items.some(action => action.id === "add-to-composer")).toBe(true);
    if (status === "offline") expect(messageActionsProps?.items.map(action => action.id))
      .toEqual(["copy-text", "add-to-composer", "copy-link"]);
    await act(async () => messageActionsProps!.onAction("add-to-composer"));
    expect(composerProps.draft.text).toBe("Retained composer#/tasks/current?message=reference-message&event=reference-completion");
    expect(composerProps.draft.atoms[0]).toMatchObject({ kind: "route-reference", sessionId: "current",
      messageId: "reference-message", eventId: "reference-completion", displayText: "Original reply" });
    expect(drafts.readSync({ profileId: "profile", sessionId: "current" })).toEqual(composerProps.draft);
    expect(select).not.toHaveBeenCalled(); expect(reconcile).not.toHaveBeenCalled(); expect(refresh).not.toHaveBeenCalled();
  });

  it("rejects a deferred offline Add after its source snapshot is replaced", async () => {
    const completion = create(EventSchema, { eventId: "reference-completion", identity: { sessionId: "current" },
      cursor: { generation: 1n, sequence: 5n }, payload: { kind: { case: "messageCompleted", value: {
        messageId: "reference-message", role: MessageRole.ASSISTANT, blocks: [{ content: { case: "text", value: "Original reply" } }]
      } } } });
    state = { ...state, status: "offline", detail: create(SnapshotSchema, { ...state.detail!, timeline: [completion] }) };
    await renderTask(); await press(mobileMessage("en", "task.moreFor", { name: "Assistant" }));
    const deferred = messageActionsProps!.onAction;
    state = { ...state, detail: create(SnapshotSchema, { ...state.detail! }) };
    await act(async () => deferred("add-to-composer"));
    expect(composerProps.draft.text).toBe("Retained composer");
    expect(drafts.readSync({ profileId: "profile", sessionId: "current" })?.text).toBe("Retained composer");
  });

  it.each([false, true])("revalidates deferred Add across an Owner refresh with authority changed=%s", async authorityChanged => {
    const completion = create(EventSchema, { eventId: "reference-completion", identity: { sessionId: "current" },
      cursor: { generation: 1n, sequence: 5n }, payload: { kind: { case: "messageCompleted", value: {
        messageId: "reference-message", role: MessageRole.ASSISTANT, blocks: [{ content: { case: "text", value: "Original reply" } }]
      } } } });
    state = { ...state, taskSource: { kind: "own" }, detail: create(SnapshotSchema, { ...state.detail!, timeline: [completion] }) };
    await renderTask();
    await press(mobileMessage("en", "task.moreFor", { name: "Assistant" }));
    const deferred = messageActionsProps!.onAction;
    const revision = create(RevisionSchema, { value: 2n });
    state = { ...state, taskSource: { kind: "own" }, owner: create(SnapshotSchema, { ...state.owner!, revision }),
      detail: create(SnapshotSchema, { ...state.detail!, revision }) };
    if (authorityChanged) headerSourceEpoch += 1;
    await renderTask();
    await act(async () => deferred("add-to-composer"));
    expect(composerProps.draft.text).toBe(authorityChanged ? "Retained composer"
      : "Retained composer#/tasks/current?message=reference-message&event=reference-completion");
    expect(drafts.readSync({ profileId: "profile", sessionId: "current" })).toEqual(composerProps.draft);
  });

  it.each([
    [{ senderSessionId: "other", senderSessionTitle: "Original title" }, "From task Original title"],
    [{ senderSessionId: "other", senderPartnerId: "partner", senderPartnerName: "Partner name" }, "From Partner Partner name"],
    [{ senderSessionId: "other" }, "From another task"]
  ] as const)("opens the typed task source %s after saving the original composer", async (taskMessageOrigin, label) => {
    const event = create(EventSchema, { eventId: "handoff", identity: { sessionId: "current" }, cursor: { generation: 1n, sequence: 9n },
      payload: { kind: { case: "messageStarted", value: { messageId: "input", role: MessageRole.USER, userInputAccepted: true, taskMessageOrigin,
        userInput: { parts: [{ content: { case: "text", value: "Unchanged body" } }] } } } } });
    if (!state.detail) throw new Error("Task requires its original detail Snapshot.");
    state = { ...state, detail: create(SnapshotSchema, { ...state.detail, timeline: [event] }) };
    await renderTask(); expect(host.textContent).toContain("Unchanged body");
    await press(label); expect(select).toHaveBeenCalledExactlyOnceWith("other");
    expect(draftFlush.mock.invocationCallOrder[0]).toBeLessThan(select.mock.invocationCallOrder[0]!);
  });
  it("renders a canonical worker report and flushes the original draft before opening its verified source", async () => {
    const origin = { goalId: "goal", workerId: "worker", leadSessionId: "current", workerSessionId: "reporting-task", workerLabel: "Reviewer", body: "Verified the release." };
    const event = create(EventSchema, { eventId: "report-event", identity: { sessionId: "current", runId: "report-run" }, cursor: { generation: 1n, sequence: 9n },
      payload: { kind: { case: "messageStarted", value: { messageId: "report", role: MessageRole.USER, userInputAccepted: true,
        userInput: { parts: [{ content: { case: "text", value: "[From Reviewer]\nVerified the release." } }] }, collaborationReportOrigin: origin } } } });
    if (!state.detail) throw new Error("Task requires its original detail Snapshot.");
    state = { ...state, detail: create(SnapshotSchema, { ...state.detail, timeline: [event] }) };
    const resolveReport = vi.fn(async () => "reporting-task");
    collaborationApi = { ownerKey: "report-owner", restore: async () => undefined, resolveReport } as unknown as import("./mobile-collaboration").MobileCollaborationApi;
    await renderTask();
    expect(host.textContent).toContain("Worker report"); expect(host.textContent).not.toContain(origin.body);
    await press("Expand Worker report"); expect(host.textContent).toContain(origin.body); expect(host.textContent).not.toContain("[From Reviewer]");
    await press("From worker Reviewer");
    expect(resolveReport).toHaveBeenCalledWith(expect.objectContaining(origin), expect.any(AbortSignal));
    expect(draftFlush).toHaveBeenCalled(); expect(select).toHaveBeenCalledExactlyOnceWith("reporting-task");
    expect(draftFlush.mock.invocationCallOrder[0]).toBeLessThan(select.mock.invocationCallOrder[0]!);
  });
  it("wires worker and sharing header state and moves the persistent new-task action to the current system bar", async () => {
    platformOS = "ios";
    dimensions = { ...dimensions, width: 800 };
    taskWindowGeometry = { width: 800, height: 844, insets: { top: 24, left: 0, right: 0, bottom: 16 },
      regularWidth: true, regularHeight: true, barEdge: "right", reservedRegionsSupported: true, regions: [] };
    observedHeaderRole = "worker";
    await renderTask();
    expect(headerProps.detailsOnly).toBe(true); expect(headerProps.primaryActionsReady).toBe(true);
    expect(headerProps.notice).toBe("Collaboration worker");
    const floating = host.querySelector('[data-testid="task.system-bar.new"]'); expect(floating).not.toBeNull();
    expect(host.querySelectorAll('button[aria-label="New"]')).toHaveLength(1);
    const composer = host.querySelector('[data-testid="task-composer"]');
    const header = host.querySelector('[data-testid="task-header"]');
    const oldRailBack = button("Task back");
    headerSourceEpoch++; await renderTask();
    expect(host.querySelector('[data-testid="task-header"]')).not.toBe(header);
    expect(oldRailBack.isConnected).toBe(false);
    expect(button("Task back")).not.toBe(oldRailBack);
    expect(host.querySelector('[data-testid="task-composer"]')).toBe(composer);
    shareSelectionActive = true; await renderTask();
    expect(headerProps.selection).toMatchObject({ allSelected: false, busy: false });
    expect(host.querySelector('[data-testid="task.system-bar.new"]')).toBeNull();
    shareSelectionActive = false; taskWindowGeometry = undefined; await renderTask();
    expect(headerProps.selection).toBeUndefined(); expect(host.querySelector('[data-testid="task.system-bar.new"]')).toBeNull();
    expect(host.querySelectorAll('button[aria-label="New"]')).toHaveLength(1);
    expect(host.querySelector('[data-testid="task-composer"]')).toBeNull();
    expect(composer).toBeNull();
    expect(host.textContent).toContain("Worker conversations are read-only");
    taskWindowGeometry = { width: 800, height: 844, insets: { top: 24, left: 0, right: 0, bottom: 16 },
      regularWidth: true, regularHeight: true, barEdge: "right", reservedRegionsSupported: true, regions: [] };
    await renderTask(); await press("New");
    expect(draftFlush).toHaveBeenCalled(); expect(onNew).toHaveBeenCalledOnce();
  });
  it("clips the whole bottom controls tree in the current pane and keeps the original Composer mounted when reservations retire", async () => {
    dimensions = { ...dimensions, width: 700 };
    await renderTask();
    const composer = host.querySelector('[data-testid="task-composer"]');
    const viewport = host.querySelector('[data-testid="task.controls-viewport"]');
    expect(viewport?.contains(composer)).toBe(true);
    expect(viewport?.hasAttribute("data-native-style")).toBe(false);
    taskWindowGeometry = { width: 700, height: 844, insets: { top: 24, left: 10, right: 10, bottom: 20 },
      regularWidth: false, regularHeight: true, barEdge: "left", reservedRegionsSupported: true,
      regions: [{ kind: "division", x: 250, y: 24, width: 20, height: 800 },
        { kind: "occlusion", x: 660, y: 24, width: 30, height: 800 }] };
    await renderTask();
    expect(host.querySelector('[data-testid="task.controls-viewport"]')).toBe(viewport);
    expect(viewport?.getAttribute("data-pointer-events")).toBe("box-none");
    expect(JSON.parse(viewport?.getAttribute("data-native-style") ?? "null"))
      .toEqual({ marginLeft: 0, marginRight: 30, marginBottom: 0, maxHeight: 800, overflow: "hidden" });
    expect(host.querySelector('[data-testid="task-composer"]')).toBe(composer);
    taskWindowGeometry = undefined; await renderTask();
    expect(viewport?.hasAttribute("data-native-style")).toBe(false);
    expect(host.querySelector('[data-testid="task-composer"]')).toBe(composer);
    expect(select).not.toHaveBeenCalled(); expect(draftFlush).not.toHaveBeenCalled();
  });
  it("keeps the detail and draft mounted across the system division while its gap has no input or accessibility tree", async () => {
    dimensions = { ...dimensions, width: 700 };
    await renderTask();
    const detail = host.querySelector('[data-testid="task.detail"]');
    const composer = host.querySelector('[data-testid="task-composer"]');
    taskWindowGeometry = { width: 700, height: 844, insets: { top: 24, left: 10, right: 10, bottom: 20 },
      regularWidth: false, regularHeight: true, barEdge: "left", reservedRegionsSupported: true,
      regions: [{ kind: "division", x: 250, y: 24, width: 20, height: 800 }] };
    await renderTask();
    expect(host.querySelector('[data-testid="task.navigation.persistent"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="task.home-column"]')?.getAttribute("data-native-style")).toContain('"width":240');
    const gap = host.querySelector('[data-testid="task.system-division"]');
    expect(gap?.getAttribute("data-native-style")).toBe('{"width":20}');
    expect(gap?.getAttribute("data-pointer-events")).toBe("none"); expect(gap?.getAttribute("aria-hidden")).toBe("true");
    expect(host.querySelector('[data-testid="task.navigation.persistent"]')?.getAttribute("data-native-style"))
      .toContain('"paddingLeft":10');
    expect(host.querySelector('[data-consumed-bottom-inset="20"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="task.detail"]')).toBe(detail); expect(host.querySelector('[data-testid="task-composer"]')).toBe(composer);
    taskWindowGeometry = undefined; await renderTask();
    expect(host.querySelector('[data-testid="task.navigation.drawer"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="task.system-division"]')).toBeNull();
    expect(host.querySelector('[data-testid="task.detail"]')).toBe(detail); expect(host.querySelector('[data-testid="task-composer"]')).toBe(composer);
    expect(select).not.toHaveBeenCalled(); expect(draftFlush).not.toHaveBeenCalled();
  });
  it("keeps one Home and the same detail and Composer while resizing through all navigation modes", async () => {
    viewState = { search: "Alpha", statusFilter: "active" };
    await renderTask();
    const detail = host.querySelector('[data-testid="task.detail"]');
    const composer = host.querySelector('[data-testid="task-composer"]');
    expect(host.querySelector('[data-testid="task.navigation.narrow"]')).not.toBeNull();
    expect(host.querySelectorAll('[data-testid="home-list"]')).toHaveLength(0);
    expect(composerProps.draft.text).toBe("Retained composer"); expect(headerProps.quickSwitch).toBeUndefined();
    dimensions = { ...dimensions, width: 650 };
    await renderTask(); await press("Quick switch");
    expect(host.querySelector('[data-testid="task.navigation.drawer"]')).not.toBeNull();
    expect(host.querySelectorAll('[data-testid="home-list"]')).toHaveLength(1);
    expect(button(mobileMessage("en", "home.openTask", { name: "Alpha" })).getAttribute("aria-selected")).toBe("true");
    await act(async () => vi.advanceTimersByTimeAsync(180));
    expect(searchHome).toHaveBeenCalledExactlyOnceWith("Alpha", "active");
    dimensions = { ...dimensions, width: 900, height: 700 };
    await renderTask();
    expect(host.querySelector('[data-testid="task.navigation.persistent"]')).not.toBeNull();
    expect(drawerProps.visible).toBe(false);
    expect(host.querySelector('[data-testid="task.home-column"]')?.textContent).toBe("");
    expect(host.querySelectorAll('[data-testid="home-list"]')).toHaveLength(1);
    await closeTaskDrawer();
    expect(host.querySelector('[data-testid="drawer-fixture"]')).toBeNull();
    expect(host.querySelector('[data-testid="task.home-column"]')?.textContent).toContain("Alpha");
    expect(host.querySelectorAll('[data-testid="home-list"]')).toHaveLength(1);
    expect(host.querySelector('[data-testid="task.detail"]')).toBe(detail);
    expect(host.querySelector('[data-testid="task-composer"]')).toBe(composer);
    expect(composerProps.draft.text).toBe("Retained composer");
    expect(headerProps.quickSwitch).toBeUndefined(); expect(headerProps.persistentNavigation).toBeDefined();
    await act(async () => vi.advanceTimersByTimeAsync(180));
    expect(searchHome.mock.calls).toEqual([["Alpha", "active"], ["Alpha", "active"]]);
    dimensions = { ...dimensions, width: 390, height: 844 };
    await renderTask();
    expect(host.querySelectorAll('[data-testid="home-list"]')).toHaveLength(0);
    expect(host.querySelector('[data-testid="task.detail"]')).toBe(detail);
    expect(host.querySelector('[data-testid="task-composer"]')).toBe(composer);
  });

  it("waits for modal unmount and both draft flushes before selection, and reopens shared search through the captured port", async () => {
    dimensions = { ...dimensions, width: 650 };
    await renderTask(); await press("Quick switch");
    let releaseFlush!: () => void;
    draftFlush.mockImplementationOnce(() => new Promise<void>(resolve => { releaseFlush = resolve; }));
    await press(mobileMessage("en", "home.openTask", { name: "Beta" }));
    expect(drawerProps.visible).toBe(false); expect(host.querySelector('[data-testid="drawer-fixture"]')).not.toBeNull();
    expect(select).not.toHaveBeenCalled(); expect(draftFlush).not.toHaveBeenCalled();
    await closeTaskDrawer();
    expect(draftFlush).toHaveBeenCalledExactlyOnceWith({ profileId: "profile", sessionId: "current" });
    expect(select).not.toHaveBeenCalled(); expect(newTaskFlush).not.toHaveBeenCalled();
    await act(async () => releaseFlush());
    expect(newTaskFlush).toHaveBeenCalledOnce(); expect(select).toHaveBeenCalledExactlyOnceWith("other");
    expect(draftFlush.mock.invocationCallOrder[0]).toBeLessThan(newTaskFlush.mock.invocationCallOrder[0]);
    expect(newTaskFlush.mock.invocationCallOrder[0]).toBeLessThan(select.mock.invocationCallOrder[0]);
    expect(onNavigated).toHaveBeenCalledOnce();

    await renderTask();
    let searchDelivery: (() => void) | undefined;
    await act(async () => { searchDelivery = taskNavigationPort!({ kind: "search" }, true); });
    expect(searchDelivery).toBeTypeOf("function"); expect(drawerProps.visible).toBe(false);
    expect(onSearchFocus).not.toHaveBeenCalled();
    await act(async () => searchDelivery!());
    expect(onSearchFocus).toHaveBeenCalledOnce(); expect(drawerProps.visible).toBe(true);
    expect(host.querySelectorAll('[data-testid="home-list"]')).toHaveLength(1);
    draftFlush.mockRejectedValueOnce(new Error("Draft storage failed"));
    await press(message("common.new")); await closeTaskDrawer();
    expect(onNew).not.toHaveBeenCalled(); expect(select).toHaveBeenCalledOnce();
    expect(host.textContent).toContain("Draft storage failed");
  });

  it("shows and clears paired draft badges on unopened tasks in Home", async () => {
    let publish!: (next: { readonly sessionIds: ReadonlySet<string>; readonly hasNewComposerDraft: boolean }) => void;
    watchPairedDraftPresence.mockImplementation((onChange) => {
      publish = onChange;
      onChange({ sessionIds: new Set(["current", "other"]), hasNewComposerDraft: false });
      return () => {};
    });
    onTestFinished(() => { watchPairedDraftPresence.mockReset(); });
    await act(async () => root.render(createElement(App)));
    expect(host.querySelector('[data-testid="session-draft-badge-other"]')?.textContent).toBe("Draft");
    await act(async () => publish({ sessionIds: new Set(), hasNewComposerDraft: false }));
    expect(host.querySelector('[data-testid="session-draft-badge-other"]')).toBeNull();
  });
});
