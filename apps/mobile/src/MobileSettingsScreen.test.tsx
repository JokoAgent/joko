// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import { widgetComputer } from "./mobile-widget-usage";
import { usageComputerKey } from "./mobile-usage-choice";
import { Code, ConnectError } from "@connectrpc/connect";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CapabilitySupport, ExternalSessionImportItemSchema, ExternalSessionImportJobSchema, MemorySettingsSchema, MemorySearchProvidersSchema, SavedMemoryScopeSchema, SavedMemoryEntrySchema, SavedMemoryReadSchema,
  ScanExternalSessionsResponseSchema,
  ConnectionSchema,
  ConnectionState,
  DeviceAuthorizationState,
  DeviceKind,
  DevicePresenceState,
  DeviceSchema,
  ProviderAccountUsageSnapshotSchema,
  ProviderSharingInsightsSchema,
  ProviderSharingOwnedSchema,
  JoinedTaskShareSchema,
  ProviderSharingReceivedSchema,
  type ProviderAccountUsageSnapshot,
  UsageHistorySchema,
  SnapshotSchema
} from "@joko/contracts";
import { GetServerAccessSettingsResponseSchema, ServerAccessEntrySchema } from '@joko/contracts';
import { CheckPiReleasesResponseSchema, PiReleaseStateSchema } from "@joko/contracts";
import { MobileServerAccessSettings } from './MobileServerAccessSettings';
import { emptyMobileAutomationsState } from "./mobile-automation";
import { mobileComputerUsage } from "./mobile-computer-usage";
import type { MobileShareReceipt } from "./mobile-provider-sharing";
import type { MobileSavedMemoryApi, MobileState, SavedMobileConnection } from "./mobile-client";
import { emptyMobileFilesState } from "./workspace-files";
import { emptyMobilePartnerPrivateState } from "./mobile-partner-private";
import {
  MobileSettingsScreen,
  resolveMobileSettingsCurrentDevice,
  type MobileSettingsClient,
  type MobileSettingsColors
} from "./MobileSettingsScreen";
import type { MobileThemePreferenceState } from "./mobile-theme-preference";
import type { MobileDiagnosticsState } from "./mobile-diagnostics";
import type { MobileLocalePreferenceState } from "./mobile-locale-preference";
import { MobileDeviceAuthorizationSettings } from "./MobileDeviceAuthorizationSettings";
import { formatDeviceTransportRequest, type DeviceAuthorizationOwner, type DeviceAuthorizationView, type DeviceInvitation } from "@joko/connection-transport/device-authorization";
import { MobileVoiceDictionaryReadOnlyCache } from "./mobile-voice-dictionary-readonly-cache";
import { MobileVoiceDictionaryReadOnlyController } from "./mobile-voice-dictionary-readonly-controller";
import type { MobileVoicePreferencesStoreState } from "./mobile-voice-preferences-store";
import type { MobileUpdateControllerState } from "./mobile-update-controller";
import type { MobilePushControllerState } from "./mobile-push-controller";
import { lazyWallpaperFiles, MobileWallpaperStore } from "./mobile-wallpaper";
import { MobileMemoryReadsFooter, useMobileMemoryReads } from "./MobileMemoryReadsFooter";
import { MobileMemorySearch } from "./MobileContextSheet";
import type { TimelineRow } from "./timeline";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const native = vi.hoisted(() => ({
  alert: vi.fn(),
  pickWallpaper: vi.fn(),
  iconBinding: vi.fn<() => import("./mobile-app-icon").MobileAppIconBinding | undefined>(),
  copied: vi.fn(async (_value: string) => undefined),
  scan: undefined as ((event: { data: string }) => void) | undefined,
  requestCamera: vi.fn(async () => ({ granted: true })),
  hardwareBack: undefined as (() => boolean) | undefined
}));

vi.mock('expo-camera', () => ({
  CameraView: ({ onBarcodeScanned }: { onBarcodeScanned(event: { data: string }): void }) => { native.scan = onBarcodeScanned; return null; },
  useCameraPermissions: () => [{ granted: true }, native.requestCamera]
}));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: ({ children }: { children?: ReactNode }) => createElement("div", {}, children) }));
vi.mock("expo-image-picker", () => ({ launchImageLibraryAsync: native.pickWallpaper }));
vi.mock("./mobile-handheld", () => ({ mobileHandheld: () => null }));
vi.mock("./speaker-filter/native", () => ({ isSpeakerOnnxAvailable: () => false }));
vi.mock("./MobileSpeakerFilterScreen", () => ({ MobileSpeakerFilterScreen: () => null }));
vi.mock("./MobileMarkdownMessage", () => ({ MobileMarkdownMessage: ({ text }: { text: string }) => createElement("p", {}, text) }));

vi.mock("react-native", async () => {
  const React = await import("react");
  const element = (tag: string) => ({ accessibilityLabel, accessibilityRole, accessibilityState, accessibilityValue,
    accessibilityActions: _accessibilityActions, onAccessibilityAction, onLayout,
    onStartShouldSetResponder: _onStartShouldSetResponder, onMoveShouldSetResponder: _onMoveShouldSetResponder,
    onResponderTerminationRequest: _onResponderTerminationRequest,
    onResponderGrant, onResponderMove, onResponderRelease, onResponderTerminate,
    accessible: _accessible, pointerEvents: _pointerEvents, testID,
    onPress, disabled,
    selectable: _selectable, contentContainerStyle: _contentContainerStyle, keyboardShouldPersistTaps: _keyboardShouldPersistTaps,
    accessibilityLiveRegion: _accessibilityLiveRegion, automaticallyAdjustKeyboardInsets: _adjustKeyboard, ...props }: Record<string, unknown> & {
      children?: React.ReactNode;
      accessibilityLabel?: string;
      accessibilityRole?: string;
      accessibilityState?: { selected?: boolean; disabled?: boolean; expanded?: boolean; checked?: boolean };
      accessibilityValue?: { min?: number; max?: number; now?: number; text?: string };
      accessibilityActions?: unknown;
      onAccessibilityAction?: (event: { nativeEvent: { actionName: string } }) => void;
      onLayout?: (event: { nativeEvent: { layout: { width: number; height: number } } }) => void;
      onStartShouldSetResponder?: () => boolean;
      onMoveShouldSetResponder?: () => boolean;
      onResponderTerminationRequest?: () => boolean;
      onResponderGrant?: (event: { nativeEvent: { locationX: number; pageX?: number } }) => void;
      onResponderMove?: (event: { nativeEvent: { locationX: number; pageX?: number } }) => void;
      onResponderRelease?: (event: { nativeEvent: { locationX: number; pageX?: number } }) => void;
      onResponderTerminate?: () => void;
      accessible?: boolean;
      pointerEvents?: string;
      testID?: string;
      onPress?: () => void;
      disabled?: boolean;
      selectable?: boolean;
      contentContainerStyle?: unknown;
      keyboardShouldPersistTaps?: unknown;
      accessibilityLiveRegion?: unknown;
    }) => {
      const styles = Array.isArray(props.style) ? props.style : [props.style];
      const mergedStyle = Object.assign({}, ...styles.filter(Boolean));
      const backgroundColor = mergedStyle.backgroundColor;
      const borderRadius = mergedStyle.borderRadius;
      return React.createElement(tag, {
        ...props,
        ref: (node: HTMLElement | null) => {
          if (node) {
            Object.assign(node, {
              __rnAccessibilityAction: onAccessibilityAction,
              __rnPress: disabled ? undefined : onPress,
              __rnLayout: onLayout,
              __rnResponderGrant: onResponderGrant,
              __rnResponderMove: onResponderMove,
              __rnResponderRelease: onResponderRelease,
              __rnResponderTerminate: onResponderTerminate,
            });
          }
        },
        ...(testID ? { "data-testid": testID } : {}),
        ...(accessibilityLabel ? { "aria-label": accessibilityLabel } : {}),
        ...(accessibilityRole ? { role: accessibilityRole } : {}),
        ...(accessibilityState?.checked === undefined ? {} : { "aria-checked": accessibilityState.checked }),
        ...(accessibilityState?.selected === undefined ? {} : { "aria-checked": accessibilityState.selected }),
        ...(accessibilityState?.disabled === undefined ? {} : { "aria-disabled": accessibilityState.disabled }),
        ...(accessibilityValue?.min === undefined ? {} : { "aria-valuemin": accessibilityValue.min }),
        ...(accessibilityValue?.max === undefined ? {} : { "aria-valuemax": accessibilityValue.max }),
        ...(accessibilityValue?.now === undefined ? {} : { "aria-valuenow": accessibilityValue.now }),
        ...(accessibilityValue?.text === undefined ? {} : { "aria-valuetext": accessibilityValue.text }),
        ...(onPress ? { onClick: onPress } : {}),
        ...(disabled ? { disabled: true } : {}),
        style: undefined,
        "data-native-background": typeof backgroundColor === "string" ? backgroundColor : undefined,
        "data-native-radius": typeof borderRadius === "number" ? String(borderRadius) : undefined
      }, props.children);
    };
  return {
    Alert: { alert: native.alert },
    Modal: ({ children, visible = true }: { children?: ReactNode; visible?: boolean }) => visible ? React.createElement("div", { role: "dialog" }, children) : null,
    AppState: { currentState: "active", addEventListener: () => ({ remove: () => undefined }) },
    BackHandler: { addEventListener: (_name: string, handler: () => boolean) => {
      native.hardwareBack = handler;
      return { remove: () => { if (native.hardwareBack === handler) native.hardwareBack = undefined; } };
    } },
    Platform: { OS: "android" },
    ActivityIndicator: element("span"),
    Pressable: element("button"),
    ScrollView: element("div"),
    FlatList: ({ ListHeaderComponent, ListEmptyComponent }: { ListHeaderComponent: React.ReactNode; ListEmptyComponent: React.ReactNode }) =>
      React.createElement("div", {}, ListHeaderComponent, ListEmptyComponent),
    Switch: ({ accessibilityLabel, value, onValueChange, disabled }: {
      accessibilityLabel?: string;
      value?: boolean;
      onValueChange?: (value: boolean) => void;
      disabled?: boolean;
    }) => React.createElement("input", {
      type: "checkbox",
      "aria-label": accessibilityLabel,
      checked: value,
      disabled,
      onChange: (event: React.ChangeEvent<HTMLInputElement>) => onValueChange?.(event.currentTarget.checked)
    }),
    StyleSheet: { create: <T,>(value: T) => value },
    Text: element("span"),
    TextInput: ({ accessibilityLabel, value, onChangeText, editable = true, multiline, placeholderTextColor: _placeholderColor, ...props }: {
      accessibilityLabel?: string;
      value?: string;
      onChangeText?: (value: string) => void;
      editable?: boolean;
      multiline?: boolean;
      placeholderTextColor?: string;
    }) => React.createElement(multiline ? "textarea" : "input", {
      ...props,
      "aria-label": accessibilityLabel,
      value,
      disabled: !editable,
      onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => onChangeText?.(event.target.value),
      style: undefined
    }),
    View: element("div")
  };
});

vi.mock("expo-clipboard", () => ({ setStringAsync: native.copied }));
vi.mock("expo-crypto", async () => ({ randomUUID: (await import("node:crypto")).randomUUID }));
vi.mock('react-native-svg', () => ({ default: 'svg', Rect: 'rect',
  SvgXml: ({ width }: { width: number }) => createElement("svg", { width }) }));
vi.mock("./mobile-app-icon", async original => ({
  ...await original<typeof import("./mobile-app-icon")>(), mobileAppIconBinding: native.iconBinding
}));
vi.mock("expo-constants", () => ({ default: { expoConfig: { version: "0.1.0-test" } } }));

const colors: MobileSettingsColors = {
  background: "#fafafa",
  surface: "#fff",
  ink: "#111",
  muted: "#666",
  border: "#ddd",
  accent: "#f90",
  negative: "#b00",
  brandBackground: "#fff0d0"
};

const profile: SavedMobileConnection = {
  profileId: "profile-current",
  origin: "http://192.168.1.20:4318",
  serverId: "node-current",
  connectionId: "connection-current",
  deviceId: "device-current",
  displayName: "Field phone",
  automatic: false,
  credentialState: "available",
  pendingOperations: []
};

const connection = create(ConnectionSchema, {
  connectionId: profile.connectionId,
  connectionProfileId: profile.profileId,
  deviceId: profile.deviceId,
  state: ConnectionState.CONNECTED,
  version: { revision: { value: 4n } }
});

const device = create(DeviceSchema, {
  deviceId: profile.deviceId,
  displayName: "Field phone",
  defaultDisplayName: "Native phone",
  manualDisplayName: "Field phone",
  kind: DeviceKind.MOBILE,
  platform: "android",
  appVersion: "0.1.0",
  connectionIds: [profile.connectionId],
  presence: DevicePresenceState.ONLINE,
  version: { revision: { value: 5n } }
});

function mobileState(patch: Partial<MobileState> = {}): MobileState {
  return {
    status: "connected",
    busy: false,
    node: {
      serverId: profile.serverId,
      displayName: "Joko studio",
      version: "1.4.0",
      apiVersion: "joko.v1",
      health: 1,
      pairingEnabled: true
    },
    origin: profile.origin,
    saved: [profile],
    activeProfileId: profile.profileId,
    connectionMode: "saved",
    discoveryState: "idle",
    nearby: [],
    owner: create(SnapshotSchema, {
      snapshotId: "owner-current",
      generation: 1n,
      server: {
        serverId: profile.serverId,
        displayName: "Joko studio",
        version: "1.4.0",
        apiVersion: "joko.v1",
        health: 1,
        pairingEnabled: true
      },
      connections: [connection],
      devices: [device]
    }),
    older: [],
    live: [],
    liveStatus: "streaming",
    historyBusy: false,
    historyEnd: false,
    pending: [],
    homeSearchQuery: "",
    homeSearchFilter: "active",
    homeSearchStatus: "idle",
    homeSearchMatches: [],
    files: emptyMobileFilesState(),
    automations: emptyMobileAutomationsState(),
    partnerPrivate: emptyMobilePartnerPrivateState(),
    ...patch
  };
}

function mobileClient(patch: Partial<MobileSettingsClient> = {}): MobileSettingsClient {
  return {
    renameCurrentDevice: vi.fn(async () => true),
    resetCurrentDevice: vi.fn(async () => create(DeviceSchema, {
      ...device, displayName: device.defaultDisplayName, manualDisplayName: undefined
    })),
    reconcile: vi.fn(async () => undefined),
    dismissUnconfirmed: vi.fn(async () => undefined),
    ...patch
  };
}

const readyTheme: MobileThemePreferenceState = { status: "ready", preference: "system", saving: false };
const readyLocale: MobileLocalePreferenceState = {
  status: "ready",
  preference: "system",
  effectiveLocale: "en",
  saving: false
};
const readyDiagnostics: MobileDiagnosticsState = {
  status: "ready",
  enabled: false,
  saving: false,
  exporting: false,
  eventCount: 0
};
const readyVoiceDictionary: MobileVoicePreferencesStoreState = {
  status: "ready",
  saving: false,
  document: {
    version: 1,
    revision: 0,
    preferencesRevision: 0,
    refinementInstructions: "",
    recognitionContextEnabled: false, recognitionContextData: [],
    autoLearningEnabled: true,
    usage: { voiceStarts: 0, correctionObservations: 0, lastVoiceStartedAt: null, lastCorrectionAt: null },
    history: []
  }
};
const readyUpdates: MobileUpdateControllerState = {
  status: "ready",
  startup: "ready",
  channel: "stable",
  betaEnabled: true,
  channelSaving: false,
  manualPhase: "idle",
  pendingRestart: false,
  running: {
    appVersion: "0.1.0",
    runtimeVersion: "runtime-test",
    updateId: "12345678-aaaa-bbbb-cccc-123456789abc",
    channel: "stable",
    createdAt: new Date(2026, 8, 21, 9, 30),
    isEnabled: true,
    isEmbeddedLaunch: false,
    isEmergencyLaunch: false
  },
  forcedChecking: false,
  forcedCheckFailed: false,
  authorityAvailable: true
};
const readyPush: MobilePushControllerState = {
  enabled: false,
  saving: false,
  status: "unsupported-platform"
};

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  native.alert.mockReset();
  native.iconBinding.mockReset();
  native.copied.mockClear();
  native.scan = undefined;
  native.hardwareBack = undefined;
});

function mount(options: {
  state?: MobileState;
  colors?: MobileSettingsColors;
  foreground?: boolean;
  theme?: MobileThemePreferenceState;
  wallpaper?: MobileWallpaperStore;
  locale?: MobileLocalePreferenceState;
  diagnostics?: MobileDiagnosticsState;
  voiceDictionary?: MobileVoicePreferencesStoreState;
  updates?: MobileUpdateControllerState;
  push?: MobilePushControllerState;
  client?: MobileSettingsClient;
  onOpenSession?: (sessionId: string) => void;
} = {}) {
  const container = document.createElement("div");
  const client = options.client ?? mobileClient();
  const onThemeChange = vi.fn(async () => undefined);
  const onLocaleChange = vi.fn(async () => undefined);
  const onPushBackgroundModeChange = vi.fn(async (_mode: string) => undefined);
  const onPushEnabledChange = vi.fn(async (_enabled: boolean) => undefined);
  const onPushPreviewEnabledChange = vi.fn(async (_enabled: boolean) => undefined);
  const onDiagnosticsEnabledChange = vi.fn(async (_enabled: boolean) => undefined);
  const onDiagnosticsClear = vi.fn(async () => undefined);
  const onDiagnosticsExport = vi.fn(async () => undefined);
  const onChannelChange = vi.fn(async () => undefined);
  const onCheck = vi.fn(async () => undefined);
  const onReset = vi.fn(async () => undefined);
  const onBack = vi.fn();
  const readOnlyDictionary = new MobileVoiceDictionaryReadOnlyController(new MobileVoiceDictionaryReadOnlyCache({
    getItem: async () => null, setItem: async () => undefined, removeItem: async () => undefined, getAllKeys: async () => []
  }), async () => { throw new Error("No read-only source fixture."); });
  const onConnections = vi.fn();
  const onDevices = vi.fn();
  let state = options.state ?? mobileState();
  let foreground = options.foreground ?? true;
  let theme = options.theme ?? readyTheme;
  let locale = options.locale ?? readyLocale;
  let diagnostics = options.diagnostics ?? readyDiagnostics;
  let voiceDictionary = options.voiceDictionary ?? readyVoiceDictionary;
  let updates = options.updates ?? readyUpdates;
  let push = options.push ?? readyPush;
  const render = () => createElement(MobileSettingsScreen, {
    colors: options.colors ?? colors,
    state,
    foreground,
    theme,
    wallpaper: options.wallpaper,
    locale,
    diagnostics,
    voiceDictionary,
    readOnlyDictionary,
    updates,
    push,
    updateActions: { onChannelChange, onCheck, onReset },
    client,
    onThemeChange,
    onLocaleChange,
    onPushEnabledChange,
    onPushBackgroundModeChange,
    onPushPreviewEnabledChange,
    onDiagnosticsEnabledChange,
    onDiagnosticsClear,
    onDiagnosticsExport,
    onVoiceDictionaryRetry: vi.fn(async () => undefined),
    onVoiceDictionaryReset: vi.fn(async () => undefined),
    onVoiceInstructionsChange: vi.fn(async () => undefined),
    onVoiceAutoLearningChange: vi.fn(async () => undefined),
    onBack,
    onConnections,
    onDevices,
    onOpenSession: options.onOpenSession,
    appVersion: "0.1.0-test"
  });
  root = createRoot(container);
  act(() => root!.render(render()));
  return {
    container,
    client,
    onThemeChange,
    onLocaleChange,
    onPushEnabledChange,
    onPushBackgroundModeChange,
    onPushPreviewEnabledChange,
    onDiagnosticsEnabledChange,
    onDiagnosticsClear,
    onDiagnosticsExport,
    onChannelChange,
    onCheck,
    onReset,
    onBack,
    onConnections,
    onDevices,
    rerender: (next: { state?: MobileState; foreground?: boolean; theme?: MobileThemePreferenceState;
      locale?: MobileLocalePreferenceState;
      diagnostics?: MobileDiagnosticsState; voiceDictionary?: MobileVoicePreferencesStoreState;
      updates?: MobileUpdateControllerState; push?: MobilePushControllerState }) => {
      state = next.state ?? state;
      foreground = next.foreground ?? foreground;
      theme = next.theme ?? theme;
      locale = next.locale ?? locale;
      diagnostics = next.diagnostics ?? diagnostics;
      voiceDictionary = next.voiceDictionary ?? voiceDictionary;
      updates = next.updates ?? updates;
      push = next.push ?? push;
      act(() => root!.render(render()));
    }
  };
}

it("stages Pi on the selected paired computer and retires its receipt with the saved entry", async () => {
  const office = { ...profile, profileId: "office-pi", displayName: "Office Pi", serverId: "office-server", origin: "https://office.example" };
  let state = create(PiReleaseStateSchema, { bundledVersion: "1.5.2", currentVersion: "1.5.2", selectedVersion: "1.5.2", selectionRevision: 7n });
  const select = vi.fn(async (version: string) => {
    state = create(PiReleaseStateSchema, { ...state, selectedVersion: version, restartRequired: true, selectionRevision: 8n });
    return state;
  });
  const read = vi.fn<NonNullable<MobileSettingsClient["readPiReleaseSettings"]>>(async (_profileId, signal) => ({
    state, isCurrent: () => !signal.aborted, refresh: async () => state, select,
    check: async () => create(CheckPiReleasesResponseSchema, { latestVersion: "1.5.3", publishedVersions: ["1.5.3"] })
  }));
  const mounted = mount({ state: mobileState({ saved: [profile, office] }), client: mobileClient({ readPiReleaseSettings: read }) });
  act(() => button(mounted.container, "Pi versions").click());
  await act(async () => button(mounted.container, "Office Pi").click());
  expect(read).toHaveBeenCalledExactlyOnceWith(office.profileId, expect.any(AbortSignal));
  await act(async () => button(mounted.container, "Check published versions").click());
  expect(input(mounted.container, "Pi version").value).toBe("1.5.3");
  act(() => button(mounted.container, "Select version").click());
  expect(select).not.toHaveBeenCalled();
  await act(async () => button(mounted.container, "Install or switch").click());
  expect(select).toHaveBeenCalledExactlyOnceWith("1.5.3", 7n, expect.any(AbortSignal));
  expect(mounted.container.textContent).toContain("Restart the Joko service to use 1.5.3.");
  mounted.rerender({ state: mobileState({ saved: [profile, { ...office, entryId: "replacement-entry" }] }) });
  expect(mounted.container.textContent).not.toContain("Restart the Joko service to use 1.5.3.");
  expect(read.mock.calls[0]![1].aborted).toBe(true);
});

function button(container: HTMLElement, label: string): HTMLButtonElement {
  const match = container.querySelector(`button[aria-label="${label}"]`);
  if (!(match instanceof HTMLButtonElement)) throw new Error(`Missing button ${label}`);
  return match;
}

function input(container: HTMLElement, label: string): HTMLInputElement {
  const match = container.querySelector(`input[aria-label="${label}"]`);
  if (!(match instanceof HTMLInputElement)) throw new Error(`Missing input ${label}`);
  return match;
}

function changeInput(element: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const prototype = element instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

describe("MobileSettingsScreen", () => {
  it("offers only compiled iOS app icons, serializes selection and reads back the system choice", async () => {
    const state = { current: null as string | null, available: ["JokoPortrait", "Unknown", "JokoNight"], dark: true };
    const pending = deferred<void>();
    const select = vi.fn(async (_name: string | null) => pending.promise);
    const read = vi.fn(async () => ({ ...state }));
    native.iconBinding.mockReturnValue({ read, select });
    const view = mount({ foreground: false });
    expect(read).not.toHaveBeenCalled();
    await act(async () => view.rerender({ foreground: true }));
    const item = (name: string) => view.container.querySelector<HTMLButtonElement>(`[data-testid="settings.appIcon.${name}"]`)!;
    expect(item("open").textContent).toContain("Default");
    await act(async () => item("open").click());
    expect(item("compact")).toBeNull();
    expect(item("default").getAttribute("aria-checked")).toBe("true");
    const portrait = item("portrait");
    const night = item("night");
    expect(portrait.querySelector("svg")).not.toBeNull();
    await act(async () => { portrait.click(); night.click(); });
    expect(select).toHaveBeenCalledExactlyOnceWith("JokoPortrait");
    expect(item("open").disabled).toBe(true);
    state.current = "JokoNight";
    await act(async () => pending.resolve());
    expect(item("open").textContent).toContain("Night");
    expect(native.alert).toHaveBeenCalledWith("App icon", expect.stringContaining("Try again"));
    native.alert.mockClear();
    await act(async () => item("open").click());
    await act(async () => item("night").click());
    expect(select).toHaveBeenCalledTimes(1);
    select.mockRejectedValueOnce(new Error("not available"));
    await act(async () => item("open").click());
    vi.useFakeTimers();
    try {
      await act(async () => item("default").click());
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    } finally { vi.useRealTimers(); }
    expect(select).toHaveBeenLastCalledWith(null);
    expect(native.alert).toHaveBeenCalledWith("App icon", expect.stringContaining("Try again"));
    expect(item("open").textContent).toContain("Night");
    state.available = [];
    await act(async () => view.rerender({ foreground: false }));
    await act(async () => view.rerender({ foreground: true }));
    expect(item("open")).toBeNull();
  });

  it.each(["resolved", "rejected"])("reads a delayed return to the default icon without replaying a %s system request", async outcome => {
    const current = { current: "JokoPortrait" as string | null, available: ["JokoPortrait"], dark: true };
    const read = vi.fn(async () => ({ ...current }))
      .mockResolvedValueOnce(current).mockResolvedValueOnce(current).mockResolvedValueOnce({ ...current, current: null });
    const select = vi.fn(async () => { if (outcome === "rejected") throw new Error("Unconfirmed callback"); });
    native.iconBinding.mockReturnValue({ read, select });
    const view = mount();
    await act(async () => {});
    const item = (name: string) => view.container.querySelector<HTMLButtonElement>(`[data-testid="settings.appIcon.${name}"]`)!;
    await act(async () => item("open").click());
    await act(async () => item("default").click());
    expect(item("open").textContent).toContain("Portrait");
    expect(item("open").disabled).toBe(true);
    await act(async () => { await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3)); });
    expect(item("open").textContent).toContain("Default");
    expect(select).toHaveBeenCalledExactlyOnceWith(null);
    expect(item("open").disabled).toBe(false);
    expect(native.alert).not.toHaveBeenCalled();
  });

  it.each([[null, "portrait", "JokoPortrait", "Portrait"], ["JokoPortrait", "default", null, "Default"]] as const)(
    "reports the actual Home Screen change from %s to %s even when the completion rejects",
    async (from, choice, to, label) => {
      const current = { current: from, available: ["JokoPortrait"], dark: true };
      const read = vi.fn(async () => ({ ...current })).mockResolvedValueOnce(current)
        .mockResolvedValueOnce({ ...current, current: to });
      const select = vi.fn(async () => { throw new Error("Unconfirmed callback"); });
      native.iconBinding.mockReturnValue({ read, select });
      const view = mount();
      await act(async () => {});
      const item = (name: string) => view.container.querySelector<HTMLButtonElement>(`[data-testid="settings.appIcon.${name}"]`)!;
      await act(async () => item("open").click());
      await act(async () => item(choice).click());
      expect(item("open").textContent).toContain(label);
      expect(select).toHaveBeenCalledExactlyOnceWith(to);
      expect(native.alert).not.toHaveBeenCalled();
    });

  it("hides iOS app icons when a read completes after the settings screen has left the foreground", async () => {
    const pending = deferred<{ current: string | null; available: string[]; dark: boolean }>();
    native.iconBinding.mockReturnValue({ read: () => pending.promise, select: vi.fn() });
    const view = mount();
    view.rerender({ foreground: false });
    await act(async () => pending.resolve({ current: null, available: ["JokoNight"], dark: false }));
    expect(view.container.querySelector('[data-testid="settings.appIcon.open"]')).toBeNull();
  });

  it("only shows the last completed assistant's memory receipts and retires a late detail with the task", async () => {
    const scope = create(SavedMemoryScopeSchema, { count: 1 });
    const read = create(SavedMemoryReadSchema, { runId: "run", scope, entryId: "note", title: "Preference" });
    const late = deferred<Awaited<ReturnType<MobileSavedMemoryApi["browse"]>>>();
    let active: AbortSignal | undefined;
    const api: MobileSavedMemoryApi = { ownerKey: "node", settings: vi.fn(), setEnabled: vi.fn(), change: vi.fn(), scopes: vi.fn(),
      reads: vi.fn(async () => new Map([["run", [read]]])),
      browse: async (_, selection, signal) => {
        expect(selection).toEqual({ case: "entryId", value: "note" }); active = signal; return late.promise;
      } };
    const rows: TimelineRow[] = ["early", "last"].map(id => ({
      id, label: "Assistant", text: id, kind: "assistant", eventId: id, sequence: 1n, memoryRunId: "run", completed: true
    }));
    function Turns({ live }: { live: boolean }) {
      const forRow = useMobileMemoryReads(live ? api : undefined, "task", rows, false);
      return <>{rows.map(row => {
        const loaded = forRow(row);
        return loaded && <div key={row.id} data-turn={row.id}>
          <MobileMemoryReadsFooter loaded={loaded} runId="run" locale="en" colors={colors} />
        </div>;
      })}</>;
    }
    const container = document.createElement("div");
    root = createRoot(container);
    await act(async () => root!.render(<Turns live />));
    expect(container.querySelector("[data-turn=early]")).toBeNull();
    expect(container.querySelector("[data-turn=last]")).not.toBeNull();
    await act(async () => { button(container, "Read 1 memory").click(); });
    await act(async () => { button(container, "Preference · Personal").click(); });
    expect(active?.aborted).toBe(false);
    await act(async () => root!.render(<Turns live={false} />));
    expect(active?.aborted).toBe(true);
    await act(async () => { late.resolve([create(SavedMemoryEntrySchema, { entryId: "note", body: "Private" })]); });
    expect(container.textContent).toBe("");
  });

  it("retires a memory search plugin toggle with the original task generation", async () => {
    const task = { sessionId: "task", runtimeGeneration: 7n };
    const before = create(MemorySearchProvidersSchema, { ...task, revision: 3n,
      providers: [{ name: "Library", extensionId: "plugin", installationId: "original", enabled: false }] });
    const late = deferred<typeof before>();
    const searchProviders = vi.fn().mockResolvedValueOnce(before).mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(create(MemorySearchProvidersSchema, { sessionId: "task", runtimeGeneration: 8n }));
    const api = { searchProviders, change: vi.fn(), browse: vi.fn(), scopes: vi.fn() };
    const container = document.createElement("div");
    root = createRoot(container);
    const render = (generation: bigint) => act(async () => root!.render(<MobileMemorySearch key={String(generation)}
      sessionId="task" runtimeGeneration={generation} api={api} locale="en" colors={colors} disabled={false} />));
    await render(7n);
    await act(async () => { button(container, "Library").click(); });
    const [, signal, change] = searchProviders.mock.calls[1]!;
    expect(change).toEqual({ revision: 3n, source: before.providers[0] });
    expect(signal.aborted).toBe(false);
    await render(8n);
    expect(signal.aborted).toBe(true);
    await act(async () => late.resolve(create(MemorySearchProvidersSchema, { ...task, revision: 4n,
      providers: [{ ...before.providers[0]!, enabled: true }] })));
    expect(container.textContent).not.toContain("Library");
  });

  it("retires the reply memory detail when the same project ID changes revision", async () => {
    const scope = create(SavedMemoryScopeSchema, { targetId: "project", targetRevision: 7n });
    const read = create(SavedMemoryReadSchema, { runId: "run", scope, entryId: "note", title: "Preference" });
    const api: MobileSavedMemoryApi = { ownerKey: "node", settings: vi.fn(), setEnabled: vi.fn(), change: vi.fn(), scopes: vi.fn(),
      reads: async () => new Map([["run", [read]]]),
      browse: async () => [create(SavedMemoryEntrySchema, { entryId: "note", title: "Preference", body: "Old project details" })] };
    const container = document.createElement("div");
    root = createRoot(container);
    const render = (targetRevision: bigint) => act(async () => root!.render(<MobileMemoryReadsFooter
      loaded={{ owner: "node", sessionId: "task", api, reads: new Map([["run", [{ ...read, scope: { ...scope, targetRevision } }]]]) }}
      runId="run" locale="en" colors={colors} />));
    await render(7n);
    await act(async () => { button(container, "Read 1 memory").click(); });
    await act(async () => { button(container, "Preference · Project").click(); });
    expect(container.textContent).toContain("Old project details");
    await render(8n);
    expect(container.textContent).not.toContain("Old project details");
    await render(7n);
    expect(container.textContent).not.toContain("Old project details");
  });

  it("keeps the original project and entry revision when editing and deleting saved memories", async () => {
    const personal = create(SavedMemoryScopeSchema, { count: 1 });
    const project = create(SavedMemoryScopeSchema, { targetId: "repo", targetRevision: 7n, count: 1,
      displayName: "Repo", projectPath: "/work/repo" });
    const note = create(SavedMemoryEntrySchema, { entryId: "note", kind: "project", revision: 3n,
      title: "Build command", body: "Original", updatedAt: { seconds: 100n } });
    const late = deferred<(typeof note)[]>();
    let enabled = false, removed = false;
    const settings = async () => create(MemorySettingsSchema, {
      makerSupport: CapabilitySupport.SUPPORTED, makerEnabled: enabled, savedEntriesAvailable: true
    });
    const api: MobileSavedMemoryApi = {
      ownerKey: "home", settings, scopes: async () => [personal, project],
      setEnabled: vi.fn<MobileSavedMemoryApi["setEnabled"]>(async value => { enabled = value; return settings(); }),
      browse: vi.fn<MobileSavedMemoryApi["browse"]>(async (scope, selection) => {
        if (scope === personal) return selection.value ? late.promise : [];
        return removed ? [] : [note];
      }),
      change: vi.fn<MobileSavedMemoryApi["change"]>(async (_scope, original, edit) => {
        if (!edit) { removed = true; return undefined; }
        return create(SavedMemoryEntrySchema, { ...original, ...edit, revision: original.revision + 1n });
      })
    };
    const { container } = mount({ client: mobileClient({ savedMemoryApi: () => api }) });
    const press = async (label: string) => act(async () => { button(container, label).click(); });
    await press("Memory settings");
    expect(container.textContent).toContain("Memory is off");
    await act(async () => { input(container, "Enable Maker Memory").click(); });
    expect(api.setEnabled).toHaveBeenCalledWith(true, expect.any(AbortSignal));
    expect(input(container, "Enable Maker Memory").checked).toBe(true);
    await act(async () => { changeInput(input(container, "Search memories"), "slow"); });
    await press("Repo · 1");
    await act(async () => { late.resolve([create(SavedMemoryEntrySchema, { ...note, title: "Late private result" })]); });
    expect(container.textContent).not.toContain("Late private result");
    expect(container.textContent).toContain("/work/repo");
    await press(note.title);
    expect(container.textContent).toContain("Original");
    await press("Edit");
    const body = "Revised\n\n- 保留两段\n- Keep this line";
    const editor = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Content"]')!;
    expect(editor.value).toBe("Original");
    await act(async () => { changeInput(editor, body); });
    expect(api.change).not.toHaveBeenCalled();
    await press("Save");
    expect(api.change).toHaveBeenCalledWith(project, note, { title: note.title, body }, expect.any(AbortSignal));
    await press("Back");
    expect(container.textContent).toContain("Revised");
    await press("Delete memory");
    await press("Cancel");
    expect(api.change).toHaveBeenCalledOnce();
    await press("Delete memory");
    await press("Delete");
    expect(api.change).toHaveBeenLastCalledWith(project, expect.objectContaining({ revision: 4n }), undefined, expect.any(AbortSignal));
    expect(container.textContent).not.toContain(note.title);
  });

  it("retires the saved memory page and ignores a late personal listing when the phone backgrounds", async () => {
    const late = deferred<Awaited<ReturnType<MobileSavedMemoryApi["browse"]>>>();
    let read: AbortSignal | undefined;
    const api: MobileSavedMemoryApi = { ownerKey: "home", change: vi.fn(), setEnabled: vi.fn(),
      settings: async () => create(MemorySettingsSchema, { savedEntriesAvailable: true }),
      scopes: async () => [create(SavedMemoryScopeSchema, { count: 1 })],
      browse: async (_scope, _selection, signal) => { read = signal; return late.promise; } };
    const view = mount({ client: mobileClient({ savedMemoryApi: () => api }) });
    await act(async () => { button(view.container, "Memory settings").click(); });
    expect(read?.aborted).toBe(false);
    view.rerender({ foreground: false });
    expect(read?.aborted).toBe(true);
    expect(view.container.querySelector('[aria-label="Memory settings"]')).toBeNull();
    view.rerender({ foreground: true });
    await act(async () => { late.resolve([create(SavedMemoryEntrySchema, { title: "Private note", kind: "user" })]); });
    expect(view.container.textContent).not.toContain("Private note");
    expect(view.container.querySelector('[aria-label="Search memories"]')).toBeNull();
  });

  it("offers a partner an explicit blank background, motion and a return to the shared app wallpaper", async () => {
    let saved: string | null = null;
    const wallpaper = new MobileWallpaperStore({
      getItem: async () => saved,
      setItem: async (_, value) => { saved = value; }, removeItem: async () => { saved = null; },
    }, true, undefined, true);
    const { container } = mount({ wallpaper });
    expect(button(container, "Follow app").disabled).toBe(true);
    await act(async () => button(container, "Off").click());
    expect(wallpaper.snapshot).toMatchObject({ mode: "off" });
    expect(wallpaper.snapshot.followApp).toBeUndefined();
    await act(async () => button(container, "Tide").click());
    await act(async () => button(container, "Animated").click());
    expect(wallpaper.snapshot).toMatchObject({ mode: "dynamic", preset: "tide" });
    expect(container.querySelector('[data-testid="settings.wallpaper.visibility"]')).toBeNull();
    await act(async () => button(container, "Follow app").click());
    expect(wallpaper.snapshot.followApp).toBe(true);
    expect(saved).toBeNull();
  });

  it("selects the five offline backgrounds and restores animation after relaunch without opening Photos", async () => {
    let saved: string | null = null;
    const storage = { getItem: async () => saved, setItem: async (_key: string, value: string) => { saved = value; },
      removeItem: async () => { saved = null; } };
    const files = vi.fn(async (): Promise<never> => { throw new Error("No native files expected."); });
    native.pickWallpaper.mockClear();
    const wallpaper = new MobileWallpaperStore(storage, true, files);
    const { container } = mount({ wallpaper });
    for (const name of ["Ember", "Aurora", "Tide", "Eclipse", "Prism"]) {
      await act(async () => button(container, name).click());
      expect(button(container, name).getAttribute("aria-checked")).toBe("true");
      expect(wallpaper.snapshot.preset).toBe(name.toLowerCase());
    }
    await act(async () => button(container, "Animated").click());
    const reopened = new MobileWallpaperStore(storage, true, files);
    await reopened.hydrate();
    expect(reopened.snapshot).toMatchObject({ mode: "dynamic", preset: "prism" });
    await act(async () => button(container, "Off").click());
    expect(wallpaper.snapshot.mode).toBe("off");
    expect(button(container, "Prism").getAttribute("aria-checked")).toBe("false");
    expect(native.pickWallpaper).not.toHaveBeenCalled();
    expect(files).not.toHaveBeenCalled();
  });

  it("keeps a bundled wallpaper file module lazy on entry and reuses it across canceled picks and import", async () => {
    const storage = { getItem: vi.fn(async () => null), setItem: vi.fn(async () => {}), removeItem: vi.fn(async () => {}) };
    const files = {
      cleanUnusedCustomWallpapers: vi.fn(async () => {}),
      prepareCustomWallpaper: vi.fn(async () => ({ id: "local", video: null, width: 120, height: 240,
        imageUri: "file:///poster.jpg", videoUri: null })),
      discardCustomWallpaper: vi.fn(async () => {}), restoreCustomWallpaper: vi.fn(async () => null)
    };
    const bundled = vi.fn(() => files);
    const wallpaper = new MobileWallpaperStore(storage, true, lazyWallpaperFiles(async () => bundled()));
    const asset = { uri: "file:///picker/chosen.jpg", type: "image", width: 120, height: 240 };
    native.pickWallpaper.mockReset().mockResolvedValueOnce({ canceled: true, assets: null })
      .mockResolvedValueOnce({ canceled: false, assets: [asset] });
    const { container } = mount({ wallpaper });
    await act(async () => {});
    expect(bundled).not.toHaveBeenCalled();
    const pick = () => act(async () => { button(container, "Choose photo or video").click(); });
    await pick();
    expect(native.pickWallpaper).toHaveBeenCalledBefore(bundled);
    expect(files.cleanUnusedCustomWallpapers).not.toHaveBeenCalled();
    expect(files.prepareCustomWallpaper).not.toHaveBeenCalled();
    expect(storage.setItem).not.toHaveBeenCalled();
    await pick();
    expect(bundled).toHaveBeenCalledOnce();
    expect(files.prepareCustomWallpaper).toHaveBeenCalledExactlyOnceWith(asset);
    expect(storage.setItem).toHaveBeenCalledOnce();
    expect(button(container, "Remove").disabled).toBe(false);
  });
  it("warms only the wallpaper picker in foreground settings and joins the same load on tap", async () => {
    const storage = { getItem: vi.fn(async () => null), setItem: vi.fn(async () => {}), removeItem: vi.fn(async () => {}) };
    const loadFiles = vi.fn(async () => { throw new Error("No file reads during cancellation"); });
    const picker = deferred<{ launchImageLibraryAsync: typeof native.pickWallpaper }>();
    const load = vi.fn(() => picker.promise);
    vi.doMock("expo-image-picker", load);
    native.pickWallpaper.mockReset().mockResolvedValueOnce({ canceled: true, assets: null });
    try {
      const wallpaper = new MobileWallpaperStore(storage, true, lazyWallpaperFiles(loadFiles));
      const { container, rerender } = mount({ wallpaper, foreground: false });
      await act(async () => {});
      expect(load).not.toHaveBeenCalled();
      rerender({ foreground: true });
      await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
      expect(native.pickWallpaper).not.toHaveBeenCalled();
      expect(loadFiles).not.toHaveBeenCalled();
      await act(async () => button(container, "Choose photo or video").click());
      expect(loadFiles).not.toHaveBeenCalled();
      await act(async () => picker.resolve({ launchImageLibraryAsync: native.pickWallpaper }));
      expect(native.pickWallpaper).toHaveBeenCalledOnce();
      expect(native.pickWallpaper).toHaveBeenCalledBefore(loadFiles);
      expect(load).toHaveBeenCalledOnce();
      expect(storage.getItem).not.toHaveBeenCalled();
      expect(storage.setItem).not.toHaveBeenCalled();
      expect(button(container, "Choose photo or video").disabled).toBe(false);
    } finally {
      picker.resolve({ launchImageLibraryAsync: native.pickWallpaper });
      vi.doMock("expo-image-picker", () => ({ launchImageLibraryAsync: native.pickWallpaper }));
    }
  });

  it.each(["ready", "retry"])("loads wallpaper support during selection without touching files until the picker confirms (%s)", async mode => {
    const asset = { uri: "file:///picker/chosen.jpg", type: "image", width: 120, height: 240 };
    const storage = { getItem: vi.fn(async () => null), setItem: vi.fn(async () => {}), removeItem: vi.fn(async () => {}) };
    const files = {
      prepareCustomWallpaper: vi.fn(async () => ({ id: "chosen", video: null, width: 120, height: 240,
        imageUri: "file:///poster.jpg", videoUri: null })),
      discardCustomWallpaper: vi.fn(async () => {}), restoreCustomWallpaper: vi.fn(async () => null),
      cleanUnusedCustomWallpapers: vi.fn(async () => {})
    };
    const loading = deferred<typeof files>();
    const load = vi.fn(async () => files);
    if (mode === "ready") load.mockReturnValueOnce(loading.promise);
    else load.mockRejectedValueOnce(new Error("Module temporarily unavailable"));
    const wallpaper = new MobileWallpaperStore(storage, true, lazyWallpaperFiles(load));
    const picked = deferred<{ canceled: false; assets: typeof asset[] }>();
    native.pickWallpaper.mockReset().mockReturnValueOnce(picked.promise);
    const { container } = mount({ wallpaper });
    expect(load).not.toHaveBeenCalled();
    await act(async () => button(container, "Choose photo or video").click());
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
    expect(native.pickWallpaper).toHaveBeenCalledOnce();
    expect(native.pickWallpaper).toHaveBeenCalledBefore(load);
    expect(files.cleanUnusedCustomWallpapers).not.toHaveBeenCalled();
    expect(files.prepareCustomWallpaper).not.toHaveBeenCalled();
    expect(storage.setItem).not.toHaveBeenCalled();
    await act(async () => picked.resolve({ canceled: false, assets: [asset] }));
    if (mode === "ready") {
      expect(files.prepareCustomWallpaper).not.toHaveBeenCalled();
      expect(button(container, "Choose photo or video").disabled).toBe(true);
      await act(async () => loading.resolve(files));
    }
    expect(load).toHaveBeenCalledTimes(mode === "ready" ? 1 : 2);
    expect(files.prepareCustomWallpaper).toHaveBeenCalledExactlyOnceWith(asset);
    expect(storage.setItem).toHaveBeenCalledOnce();
    expect(button(container, "Remove").disabled).toBe(false);
  });

  it("imports only the chosen system picker result and changes or removes its wallpaper through settings", async () => {
    const asset = { uri: "file:///picker/owned.mov", type: "video", width: 120, height: 240 };
    const file = { id: "imported", video: "mov" as const, width: 120, height: 240, imageUri: "file:///poster.jpg", videoUri: "file:///loop.mov" };
    const storage = { getItem: vi.fn(async () => null), setItem: vi.fn(async () => {}), removeItem: vi.fn(async () => {}) };
    const files = { prepareCustomWallpaper: vi.fn(async () => file), discardCustomWallpaper: vi.fn(async () => {}),
      restoreCustomWallpaper: vi.fn(async () => null), cleanUnusedCustomWallpapers: vi.fn(async () => {}) };
    const wallpaper = new MobileWallpaperStore(storage, true, async () => files);
    const { container } = mount({ wallpaper, colors: { ...colors, background: "#111318", surface: "#222630", ink: "#f2f4f8" } });
    const first = deferred<{ canceled: true; assets: null }>();
    native.pickWallpaper.mockReset().mockReturnValueOnce(first.promise).mockResolvedValueOnce({ canceled: false, assets: [asset] });
    const choose = button(container, "Choose photo or video");
    expect(choose.parentElement?.closest('[data-native-background="#222630"]')).toBeTruthy();
    await act(async () => { choose.click(); choose.click(); });
    expect(native.pickWallpaper).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="settings.wallpaper.saving"]')).not.toBeNull();
    await act(async () => first.resolve({ canceled: true, assets: null }));
    expect(container.querySelector('[data-testid="settings.wallpaper.saving"]')).toBeNull();
    expect(container.querySelector('[data-testid="settings.wallpaper.remove"]')).toBeNull();
    expect(files.prepareCustomWallpaper).not.toHaveBeenCalled(); expect(storage.setItem).not.toHaveBeenCalled();
    await act(async () => button(container, "Choose photo or video").click());
    expect(native.pickWallpaper).toHaveBeenCalledWith({ mediaTypes: ["images", "videos"], quality: 1 });
    expect(native.pickWallpaper).toHaveBeenCalledTimes(2);
    expect(files.prepareCustomWallpaper).toHaveBeenCalledWith(asset); expect(wallpaper.snapshot.mode).toBe("dynamic");
    expect(container.querySelector('[data-testid="settings.wallpaper.remove"]')).toBe(button(container, "Remove"));
    await act(async () => button(container, "Static").click()); expect(wallpaper.snapshot.mode).toBe("static");
    await act(async () => button(container, "Remove").click());
    expect(container.querySelector('[data-testid="settings.wallpaper.remove"]')).toBeNull();
    expect(wallpaper.snapshot.mode).toBe("off"); expect(files.discardCustomWallpaper).toHaveBeenCalledWith(file.id);
  });
  it.each(["picker", "remove"])("keeps a replacement wallpaper when an earlier %s action arrives late", async kind => {
    const asset = { uri: "file:///picker/owned.jpg", type: "image" as const, width: 120, height: 240 };
    const file = (id: string) => ({ id, video: null, width: 120, height: 240, imageUri: "file:///" + id + ".jpg", videoUri: null });
    const storage = { getItem: vi.fn(async () => null), setItem: vi.fn(async () => {}), removeItem: vi.fn(async () => {}) };
    const files = { prepareCustomWallpaper: vi.fn(async () => file("old")).mockResolvedValueOnce(file("first")).mockResolvedValueOnce(file("second")),
      discardCustomWallpaper: vi.fn(async () => {}), restoreCustomWallpaper: vi.fn(async () => null), cleanUnusedCustomWallpapers: vi.fn(async () => {}) };
    const wallpaper = new MobileWallpaperStore(storage, true, async () => files);
    await wallpaper.importAsset(asset);
    const { container } = mount({ wallpaper });
    const remove = (button(container, "Remove") as HTMLButtonElement & { __rnPress(): void }).__rnPress;
    const picked = deferred<{ canceled: false; assets: typeof asset[] }>();
    native.pickWallpaper.mockReset().mockReturnValueOnce(picked.promise);
    if (kind === "picker") {
      await act(async () => button(container, "Choose photo or video").click());
      expect(native.pickWallpaper).toHaveBeenCalledOnce();
    }
    await act(async () => wallpaper.importAsset({ ...asset, uri: "file:///picker/second.jpg" }));
    if (kind === "picker") await act(async () => picked.resolve({ canceled: false, assets: [asset] }));
    else await act(async () => remove());
    expect(wallpaper.snapshot.file?.id).toBe("second");
    expect(files.prepareCustomWallpaper).toHaveBeenCalledTimes(2);
    expect(files.discardCustomWallpaper).toHaveBeenCalledExactlyOnceWith("first");
    expect(storage.removeItem).not.toHaveBeenCalled();
    await act(async () => button(container, "Remove").click());
    expect(wallpaper.snapshot.file).toBeUndefined();
    expect(files.discardCustomWallpaper).toHaveBeenLastCalledWith("second");
  });

  it.each(["success", "failure"])("does not queue removal when Settings reopens during a wallpaper save (%s)", async result => {
    const asset = { uri: "file:///picker/new.jpg", type: "image" as const, width: 120, height: 240 };
    const file = (id: string) => ({ id, video: null, width: 120, height: 240, imageUri: "file:///" + id + ".jpg", videoUri: null });
    const storage = { getItem: vi.fn(async () => null), setItem: vi.fn(async () => {}), removeItem: vi.fn(async () => {}) };
    const prepared = deferred<ReturnType<typeof file>>();
    const files = { prepareCustomWallpaper: vi.fn(() => prepared.promise).mockResolvedValueOnce(file("first")),
      discardCustomWallpaper: vi.fn(async () => {}), restoreCustomWallpaper: vi.fn(async () => null), cleanUnusedCustomWallpapers: vi.fn(async () => {}) };
    const wallpaper = new MobileWallpaperStore(storage, true, async () => files);
    await wallpaper.importAsset({ ...asset, uri: "file:///picker/first.jpg" });
    if (result === "failure") storage.setItem.mockRejectedValueOnce(new Error("storage full"));
    native.pickWallpaper.mockReset().mockResolvedValueOnce({ canceled: false, assets: [asset] });
    const original = mount({ wallpaper });
    await act(async () => button(original.container, "Choose photo or video").click());
    expect(files.prepareCustomWallpaper).toHaveBeenLastCalledWith(asset);
    act(() => root!.unmount());
    const { container } = mount({ wallpaper });
    const remove = button(container, "Remove");
    expect(wallpaper.snapshot.file?.id).toBe("first");
    expect(container.querySelector('[data-testid="settings.wallpaper.saving"]')).not.toBeNull();
    expect(remove.disabled).toBe(true);
    expect(button(container, "Choose photo or video").disabled).toBe(true);
    await act(async () => remove.click());
    await act(async () => prepared.resolve(file("second")));
    const saved = result === "success" ? "second" : "first";
    expect(wallpaper.snapshot.file?.id).toBe(saved);
    expect(files.discardCustomWallpaper).toHaveBeenCalledExactlyOnceWith(result === "success" ? "first" : "second");
    expect(storage.removeItem).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="settings.wallpaper.saving"]')).toBeNull();
    expect(button(container, "Remove").disabled).toBe(false);
    await act(async () => button(container, "Remove").click());
    expect(files.discardCustomWallpaper).toHaveBeenLastCalledWith(saved);
    expect(storage.removeItem).toHaveBeenCalledOnce();
  });

  it("drops the wallpaper picker result when the initiating settings page has closed", async () => {
    const storage = { getItem: vi.fn(async () => null), setItem: vi.fn(async () => {}), removeItem: vi.fn(async () => {}) };
    const loadFiles = vi.fn(async () => { throw new Error("A retired picker must not copy a file."); });
    const wallpaper = new MobileWallpaperStore(storage, true, loadFiles);
    const picked = deferred<{ canceled: false; assets: { uri: string; width: number; height: number }[] }>();
    native.pickWallpaper.mockReset().mockReturnValueOnce(picked.promise);
    const { container } = mount({ wallpaper });
    await act(async () => button(container, "Choose photo or video").click());
    expect(native.pickWallpaper).toHaveBeenCalledOnce();
    await act(async () => root!.render(null));
    await act(async () => picked.resolve({ canceled: false, assets: [{ uri: "file:///retired.jpg", width: 120, height: 240 }] }));
    expect(loadFiles).not.toHaveBeenCalled();
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it("keeps group notification previews available while selecting the Android connection and reading back stop", async () => {
    const view = mount({ push: { status: "registered", enabled: true, backgroundMode: "auto", saving: false } });
    const byName = (label: string) => view.container.querySelector<HTMLElement>('[aria-label="' + label + '"]');
    const list = view.container.querySelector('[data-testid="settings.main"]')!;
    expect(list.querySelector('[data-testid="settings.notifications.on"]')).toBe(byName("Always on"));
    expect(list.querySelector('[data-testid="settings.notifications.off"]')).not.toBeNull();
    expect(list.contains(byName("Notify me about tasks and groups"))).toBe(true);
    expect(byName("Show group message previews")).not.toBeNull();
    expect(byName("Show reply previews")).toBeNull();
    await act(async () => byName("Always on")!.click());
    expect(view.onPushBackgroundModeChange).toHaveBeenCalledExactlyOnceWith("on");
    view.rerender({ push: { status: "registered", enabled: true, direct: true, backgroundMode: "on", saving: false } });
    expect(view.container.textContent).toContain("Receiving notifications over the background connection");
    expect(byName("Show reply previews")).not.toBeNull();
    view.rerender({ push: { status: "unsupported-node", enabled: true, backgroundMode: "off", saving: false } });
    expect(view.container.textContent).not.toContain("Receiving notifications over the background connection");
    expect(byName("Show reply previews")).toBeNull();
  });

  it("keeps group notification previews off until this phone opts in separately", async () => {
    const view = mount({ push: { status: "registered", enabled: true, previewEnabled: true, saving: false } });
    const preview = () => view.container.querySelector<HTMLInputElement>('input[aria-label="Show group message previews"]');
    expect(preview()?.checked).toBe(false);
    await act(async () => preview()?.click());
    expect(view.onPushPreviewEnabledChange).toHaveBeenCalledExactlyOnceWith(true, "group");
    view.rerender({ push: { status: "registered", enabled: true, groupPreviewEnabled: true, saving: true } });
    expect(preview()?.disabled).toBe(true);
    expect(preview()?.checked).toBe(true);
    view.rerender({ push: readyPush });
    expect(preview()).toBeNull();
  });

  it("offers reply previews only on the supported task notification settings", async () => {
    const view = mount({ push: { status: "disabled", enabled: false, saving: false } });
    const preview = () => view.container.querySelector<HTMLInputElement>('input[aria-label="Show reply previews"]');
    expect(preview()?.disabled).toBe(true);
    view.rerender({ push: { status: "registered", enabled: true, previewEnabled: false, saving: false } });
    expect(preview()?.checked).toBe(false);
    await act(async () => preview()?.click());
    expect(view.onPushPreviewEnabledChange).toHaveBeenCalledExactlyOnceWith(true);
    view.rerender({ push: { status: "registered", enabled: true, previewEnabled: true, saving: true } });
    expect(preview()?.checked).toBe(true);
    expect(preview()?.disabled).toBe(true);
    view.rerender({ push: readyPush });
    expect(preview()).toBeNull();
  });

  it('manages server access natively and requires confirmation before stopping', async () => {
    const container = document.createElement('div'); root = createRoot(container);
    const entry = create(ServerAccessEntrySchema, { entryId: 'home', name: 'Home relay', provider: 'iroh', mode: 'relay', revision: 'r1', source: 'gui', state: 'active', enabled: true, configuredSecrets: ['servicesApiSecret'] });
    const change = vi.fn(async () => {}), api = { change, save: vi.fn(), read: async (requestId?: string) => create(GetServerAccessSettingsResponseSchema, { entries: [entry], operationState: requestId ? 'completed' : '' }) };
    await act(async () => root!.render(<MobileServerAccessSettings getApi={() => api} colors={colors} locale="en" />));
    await act(async () => button(container, 'Edit').click());
    const secret = container.querySelector<HTMLInputElement>('input[aria-label="Restricted relay issuer secret"]');
    expect(secret).toBeNull();
    await act(async () => button(container, 'More options').click());
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Restricted relay issuer secret"]')!.value).toBe('');
    await act(async () => button(container, 'Cancel').click());
    await act(async () => button(container, 'Stop').click());
    expect(button(container, 'Confirm').disabled).toBe(true); expect(change).not.toHaveBeenCalled();
    await act(async () => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    await act(async () => button(container, 'Confirm').click());
    expect(change).toHaveBeenCalledWith(expect.objectContaining({ action: 'stop', expectedRevision: 'r1', confirmDisconnection: true }));
  });
  it('accepts a server enable while polling and keeps the newer result when the poll returns', async () => {
    vi.useFakeTimers();
    try {
      const container = document.createElement('div'); root = createRoot(container);
      let entry = create(ServerAccessEntrySchema, { entryId: 'media', name: 'coturn', provider: 'coturn', mode: 'turn', revision: 'r1', source: 'gui', state: 'saved' });
      const read = vi.fn(async (id?: string) => create(GetServerAccessSettingsResponseSchema, { entries: [entry], operationState: id ? 'completed' : '' }));
      const change = vi.fn(async () => { entry = create(ServerAccessEntrySchema, { ...entry, state: 'active', enabled: true }); });
      const api = { read, change, save: vi.fn() };
      await act(async () => root!.render(<MobileServerAccessSettings getApi={() => api} colors={colors} locale="en" />));
      const stale = create(GetServerAccessSettingsResponseSchema, { entries: [entry] });
      let finish!: (value: typeof stale) => void;
      read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      await act(async () => { vi.advanceTimersByTime(3000); });
      await act(async () => button(container, 'Check and enable').click());
      expect(change).toHaveBeenCalledOnce(); expect(container.textContent).toContain('Enabled');
      await act(async () => { finish(stale); });
      expect(container.textContent).toContain('Enabled'); expect(container.textContent).not.toContain('Saved · not enabled');
    } finally { await act(async () => root?.unmount()); root = undefined; vi.useRealTimers(); }
  });

  it('closes the server access confirmation after recovering the original stop receipt', async () => {
    const container = document.createElement('div'); root = createRoot(container);
    const entry = create(ServerAccessEntrySchema, { entryId: 'home', name: 'Home relay', provider: 'iroh', mode: 'relay', revision: 'r1', source: 'gui', state: 'active', enabled: true });
    const change = vi.fn(async (_input: { requestId: string }) => { throw new Error('response lost'); });
    const read = vi.fn(async (id?: string) => create(GetServerAccessSettingsResponseSchema, { entries: [entry], operationState: id ? 'completed' : '' }));
    const api = { change, read, save: vi.fn() };
    await act(async () => root!.render(<MobileServerAccessSettings getApi={() => api} colors={colors} locale="en" />));
    await act(async () => button(container, 'Stop').click());
    await act(async () => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    await act(async () => button(container, 'Confirm').click());
    expect(change).toHaveBeenCalledOnce();
    expect(read.mock.calls.at(-1)?.[0]).toBe(change.mock.calls[0]![0].requestId);
    expect(container.querySelector('button[aria-label="Confirm"]')).toBeNull();
    expect(container.textContent).not.toContain('The action could not be confirmed');
  });

  it('opens a matching review without approving, and refuses a stale request ID', async () => {
    const container = document.createElement('div'); root = createRoot(container);
    const review = { serverId: 'node', endpointPublicKey: `ed25519:${'a'.repeat(64)}`, invitationId: '11111111-1111-4111-8111-111111111111', requestId: '22222222-2222-4222-8222-222222222222' };
    const pending: DeviceAuthorizationView = { ...review, userCode: 'ABCD-EFGH', state: 'pending', deviceName: 'New phone', platform: 'android', expiresAt: Date.now() + 600_000 };
    const resolve = vi.fn(), api = { list: async () => [pending], resolve } as unknown as DeviceAuthorizationOwner;
    const route = { origin: 'https://node.example', serverId: review.serverId, endpointPublicKey: review.endpointPublicKey };
    await act(async () => root!.render(<MobileDeviceAuthorizationSettings key="current" getApi={() => api} colors={colors} locale="en" node="Node" route={route} reviewRequest={review} />));
    expect(container.textContent).toContain('ABCD-EFGH'); expect(resolve).not.toHaveBeenCalled();
    await act(async () => root!.render(<MobileDeviceAuthorizationSettings key="stale" getApi={() => api} colors={colors} locale="en" node="Node" route={route} reviewRequest={{ ...review, requestId: '33333333-3333-4333-8333-333333333333' }} />));
    expect(container.textContent).toContain('request is unavailable'); expect(container.textContent).not.toContain('Allow connection'); expect(resolve).not.toHaveBeenCalled();
  });
  it("cancels an unused invitation after reopening without its original secret", async () => {
    const container = document.createElement("div"); root = createRoot(container);
    const invitation: DeviceAuthorizationView = { invitationId: "11111111-1111-4111-8111-111111111111", requestId: "", userCode: "",
      state: "invited", deviceName: "", platform: "", expiresAt: Date.now() + 600_000 };
    let rows = [invitation];
    const resolve = vi.fn(async () => { rows = []; return { ...invitation, state: "cancelled" as const }; });
    const api = { list: async () => rows, resolve } as unknown as DeviceAuthorizationOwner;
    await act(async () => root!.render(<MobileDeviceAuthorizationSettings getApi={() => api} colors={colors} locale="en" node="Node" />));
    expect(container.textContent).toContain("Unused invitation");
    await act(async () => Array.from(container.querySelectorAll("button")).find(button => button.textContent === "Cancel invitation")!.click());
    expect(resolve).toHaveBeenCalledExactlyOnceWith(invitation.invitationId, "", "cancelled");
    expect(container.textContent).not.toContain("Unused invitation");
  });
  it("binds scanned requests to the selected entrance and retires the camera at the invitation deadline", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-01T10:00:00Z"));
      const container = document.createElement("div"); root = createRoot(container);
      const entries = ["first", "second"].map(entryId => ({ entryId, displayName: entryId, provider: "iroh", transportKind: "iroh", requiresClientIdentity: true, origin: "http://127.0.0.1:4318" }));
      const invite = vi.fn(async ({ invitationId }: { invitationId: string }) => ({
        entries, serverId: "node", endpointPublicKey: `ed25519:${"a".repeat(64)}`, origin: entries[0]!.origin,
        authorization: { invitationId, state: DeviceAuthorizationState.INVITED, requestId: "", userCode: "", deviceName: "", platform: "",
          expiresAt: { seconds: BigInt(Math.floor(Date.now() / 1000) + 1), nanos: 0 } }
      }));
      const prepare = vi.fn(async (invitation: DeviceInvitation) => ({ ...invitation, origin: "https://node.example" }));
      const api = { list: async () => [], entries: async () => entries, create: invite, invitationEntry: prepare } as unknown as DeviceAuthorizationOwner;
      const link = formatDeviceTransportRequest({ kind: "iroh", requestId: "22222222-2222-4222-8222-222222222222", publicKey: "b".repeat(64), expiresAt: Date.now() + 60_000 });
      const action = (label: string) => Array.from(container.querySelectorAll("button")).find(item => item.textContent === label);
      const press = async (label: string) => {
        expect(action(label)?.disabled).toBe(false);
        await act(async () => action(label)!.click());
      };
      await act(async () => root!.render(<MobileDeviceAuthorizationSettings getApi={() => api} colors={colors} locale="en" node="Node" />));
      await press("Create invitation"); await press("Scan the new device request");
      await act(async () => native.scan!({ data: "ordinary text" }));
      expect(container.textContent).toContain("This is not a valid Joko device request.");
      await press("Scan again");
      await act(async () => native.scan!({ data: link }));
      expect(input(container, "Request link from the new device").value).toBe(link);
      await press("second");
      expect(input(container, "Request link from the new device").value).toBe("");
      expect(action("Prepare this invitation")?.disabled).toBe(true);
      await press("Scan the new device request");
      const retired = native.scan!;
      await act(async () => { vi.advanceTimersByTime(999); });
      expect(container.querySelector('[role="dialog"]')).not.toBeNull();
      await act(async () => { vi.advanceTimersByTime(1); });
      expect(container.querySelector('[role="dialog"]')).toBeNull();
      await press("Create invitation"); await press("Scan the new device request");
      await act(async () => retired({ data: link }));
      expect(container.querySelector('[role="dialog"]')).not.toBeNull();
      expect(input(container, "Request link from the new device").value).toBe("");
      await act(async () => native.scan!({ data: link }));
      await press("Prepare this invitation");
      expect(prepare).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ invitationId: invite.mock.calls[1]![0].invitationId }), "first", link);
    } finally { vi.useRealTimers(); }
  });
  it.each([Code.FailedPrecondition, Code.Unavailable])("handles a knock admission error before switching invitation modes (%s)", async code => {
    const container = document.createElement("div"); root = createRoot(container);
    const press = (label: string) => act(async () => {
      const target = Array.from(container.querySelectorAll("button")).find(button => button.textContent === label);
      if (!target) throw new Error(`Missing button ${label}`);
      target.click();
    });
    const createInvitation = vi.fn(async (input: { invitationId: string; allowKnock: boolean }) => ({
      origin: "https://node.example", serverId: "node", endpointPublicKey: `ed25519:${"a".repeat(64)}`, authorization: {
        invitationId: input.invitationId, state: DeviceAuthorizationState.INVITED, requestId: "", userCode: "", deviceName: "", platform: "",
        expiresAt: { seconds: BigInt(Math.floor(Date.now() / 1000) + 600), nanos: 0 }
      }
    })).mockRejectedValueOnce(new ConnectError("The first knock attempt failed.", code));
    const api = { list: async () => [], create: createInvitation } as unknown as DeviceAuthorizationOwner;
    await act(async () => root!.render(<MobileDeviceAuthorizationSettings getApi={() => api} colors={colors} locale="en" node="Node" />));
    await press("Allow knocking for 10 minutes");
    const first = createInvitation.mock.calls[0]![0];
    expect(first.allowKnock).toBe(true);
    await press("Create invitation");
    if (code === Code.Unavailable) {
      expect(createInvitation).toHaveBeenCalledTimes(1);
      await press("Allow knocking for 10 minutes");
      expect(createInvitation.mock.calls[1]?.[0]).toEqual(first);
    } else {
      expect(createInvitation.mock.calls[1]?.[0]).toMatchObject({ allowKnock: false });
      expect(createInvitation.mock.calls[1]?.[0].invitationId).not.toBe(first.invitationId);
    }
  });
  it("opens the readonly shared dictionary from Settings and voice preferences, and returns to the initiating surface", async () => {
    const mounted = mount();
    await act(async () => button(mounted.container, "Shared dictionary · read only").click());
    expect(mounted.container.textContent).toContain("No paired dictionary sources.");
    act(() => button(mounted.container, "Back to Settings").click());
    act(() => button(mounted.container, "Voice input").click());
    await act(async () => button(mounted.container, "Shared dictionary · read only").click());
    act(() => { expect(native.hardwareBack?.()).toBe(true); });
    expect(mounted.container.textContent).toContain("Refinement instructions");
    expect(mounted.onBack).not.toHaveBeenCalled();
  });

  it.each([undefined, "transparent"])("uses a reading surface for the account sharing heading only on wallpaper (%s)", async canvas => {
    const { container } = mount({ colors: { ...colors, canvas }, client: mobileClient({
      readProviderShares: vi.fn(async () => { throw new Error("offline"); })
    }) });
    await act(async () => button(container, "Account sharing").click());
    const title = Array.from(container.querySelectorAll('[role="header"]')).find(node => node.textContent === "Account sharing");
    expect(title?.getAttribute("data-native-background")).toBe(canvas ? colors.surface : null);
  });

  function sharing(ttl = 180_000) {
    const remote = { ...profile, profileId: "office", serverId: "office-server", origin: "https://office.example" };
    const expiresAt = Date.now() + ttl;
    const provider = { name: "Native · Plan", backendId: "node", providerId: "plan", nodeId: "office", generation: 1n };
    const share = create(ProviderSharingOwnedSchema, {
      shareId: "office-share", backendId: "node", providerId: "plan", providerName: "Original plan", owner: { name: "Owner" },
      members: [{ memberId: "member", generation: 3n, status: "active", person: { name: "Ava" }, homeServerId: "home" }],
      requests: [{ requestId: "request", shareId: "office-share", status: "pending", pairingCode: "0041",
        person: { name: "Morgan" }, expiresAtMs: BigInt(expiresAt) }]
    });
    const invitation = { provider, linkId: "123abcde", shareId: share.shareId, expiresAt, link: "private-invitation" };
    const execute = vi.fn<MobileShareReceipt["execute"]>(async (_id, action) => {
      if (action.kind === "issue") {
        share.invitations = [{ $typeName: "joko.v1.ProviderSharingInvitation", linkId: invitation.linkId, expiresAtMs: BigInt(expiresAt) }];
      }
      if (action.kind === "revoke") share.invitations = [];
      if (action.kind === "request") share.requests = [];
      if (action.kind === "member") share.members = [];
      return { updated: directory(remote.profileId, new AbortController().signal), invitation: action.kind === "issue" ? invitation : undefined };
    });
    const verifyInvitation = vi.fn(async () => {});
    const directory = (id: string, signal: AbortSignal): MobileShareReceipt => ({
      providers: id === remote.profileId ? [provider] : [], shares: id === remote.profileId ? [share] : [],
      isCurrent: () => !signal.aborted, ownerKey: id, execute, verifyInvitation
    });
    const read = vi.fn<NonNullable<MobileSettingsClient["readProviderShares"]>>(async (id, signal) => directory(id, signal));
    const state = mobileState({ saved: [profile, remote] });
    const view = mount({ state, client: mobileClient({ readProviderShares: read }) });
    const press = async (label: string) => act(async () => button(view.container, label).click());
    return { remote, view, read, execute, invitation, verifyInvitation, press, share, state };
  }

  it("lets a slow provider share directory finish across polls while other computers refresh independently", async () => {
    vi.useFakeTimers();
    try {
      const { read, remote, view, press } = sharing();
      const original = read.getMockImplementation()!;
      read.mockImplementation(async (id, signal) => {
        if (id === remote.profileId) await new Promise(resolve => setTimeout(resolve, 11_000));
        return original(id, signal);
      });
      await press("Account sharing");
      await act(async () => vi.advanceTimersByTimeAsync(11_000));
      expect(view.container.textContent).toContain("Original plan");
      expect(read.mock.calls.map(([id]) => id)).toEqual([profile.profileId, remote.profileId, profile.profileId]);
      await press("Original plan");
      await act(async () => vi.advanceTimersByTimeAsync(9_000));
      await press("Refresh");
      expect(read.mock.calls.filter(([id]) => id === remote.profileId)).toHaveLength(2);
      await act(async () => vi.advanceTimersByTimeAsync(11_000));
      expect(view.container.textContent).toContain("Morgan");
    } finally { vi.useRealTimers(); }
  });

  it("releases four stalled provider share reads without accepting their late accounts", async () => {
    vi.useFakeTimers();
    try {
      const saved = Array.from({ length: 5 }, (_, index) => ({ ...profile, profileId: "pc-" + index,
        serverId: "node-" + index, origin: "https://pc-" + index + ".example" }));
      const pending = deferred<MobileShareReceipt>();
      const old = create(ProviderSharingOwnedSchema, { shareId: "old", providerName: "Late plan" });
      const fresh = create(ProviderSharingOwnedSchema, { shareId: "live", providerName: "Available plan" });
      const receipt = (id: string, late: boolean): MobileShareReceipt => ({
        providers: [], shares: [late ? old : fresh], ownerKey: id, isCurrent: () => true, execute: vi.fn(), verifyInvitation: vi.fn()
      });
      const started = new Set<string>();
      const read = vi.fn<NonNullable<MobileSettingsClient["readProviderShares"]>>(async id => {
        // The second poll can run at the same instant as the first deadline.
        // Its response must be independent of the four retired operations.
        if (id === "pc-4") return receipt(id, false);
        if (started.has(id)) return { ...receipt(id, false), shares: [] };
        started.add(id);
        return pending.promise;
      });
      const view = mount({ state: mobileState({ saved }), client: mobileClient({ readProviderShares: read }) });
      await act(async () => button(view.container, "Account sharing").click());
      await act(async () => vi.advanceTimersByTimeAsync(19_999));
      expect(read).toHaveBeenCalledTimes(4);
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(read.mock.calls.slice(0, 5).map(([id]) => id)).toEqual(["pc-0", "pc-1", "pc-2", "pc-3", "pc-4"]);
      expect(view.container.textContent).toContain("Available plan");
      expect(read.mock.calls.slice(0, 4).every(([, signal]) => signal.aborted)).toBe(true);
      await act(async () => pending.resolve(receipt("pc-0", true)));
      expect(view.container.textContent).not.toContain("Late plan");
      expect(view.container.textContent).toContain("Available plan");
    } finally { vi.useRealTimers(); }
  });

  it("limits provider share directory reads to four and drops waiting computers when the page closes", async () => {
    const saved = Array.from({ length: 6 }, (_, index) => ({ ...profile, profileId: "pc-" + index,
      serverId: "node-" + index, origin: "https://pc-" + index + ".example" }));
    const pending = saved.map(() => deferred<MobileShareReceipt>());
    const read = vi.fn<NonNullable<MobileSettingsClient["readProviderShares"]>>(
      id => pending[saved.findIndex(row => row.profileId === id)]!.promise);
    const view = mount({ state: mobileState({ saved }), client: mobileClient({ readProviderShares: read }) });
    await act(async () => button(view.container, "Account sharing").click());
    const ids = () => read.mock.calls.map(([id]) => id);
    expect(ids()).toEqual(["pc-0", "pc-1", "pc-2", "pc-3"]);
    const finish = (index: number) => pending[index]!.resolve({ providers: [], shares: [], ownerKey: saved[index]!.profileId,
      isCurrent: () => true, execute: vi.fn(), verifyInvitation: vi.fn() });
    await act(async () => finish(2));
    expect(ids()).toEqual(["pc-0", "pc-1", "pc-2", "pc-3", "pc-4"]);
    await act(async () => button(view.container, "Back").click());
    expect(read.mock.calls.every(([, signal]) => signal.aborted)).toBe(true);
    await act(async () => pending.forEach((_, index) => finish(index)));
    expect(read).toHaveBeenCalledTimes(5);
  });

  it("retires a pending provider share refresh before a write without invalidating the selected receipt", async () => {
    const { read, view, press, share, execute } = sharing();
    await press("Account sharing");
    await press("Original plan");
    const selected = await read.mock.results[1]!.value as MobileShareReceipt;
    const stale = { ...selected, shares: [{ ...share }] };
    const pending = deferred<MobileShareReceipt>();
    read.mockImplementationOnce(() => pending.promise);
    await press("Refresh");
    const signal = read.mock.calls[2]![1];
    expect(signal.aborted).toBe(false);
    await press("Remove Ava");
    await press("Confirm");
    expect(signal.aborted).toBe(true);
    expect(selected.isCurrent()).toBe(true);
    expect(execute).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledTimes(4);
    await act(async () => pending.resolve(stale));
    expect(view.container.textContent).not.toContain("Ava");
  });

  it("shows a private provider share member note alongside the original identity and targets only that member", async () => {
    const { view, press, execute, share } = sharing();
    share.memberNotes = create(ProviderSharingOwnedSchema, { memberNotes: [
      { memberId: "other", text: "Wrong member", revision: 1n }, { memberId: "member", text: "Design", revision: 4n }
    ] }).memberNotes;
    await press("Account sharing");
    await press("Original plan");
    expect(view.container.textContent).toContain("Design · Ava · home");
    expect(view.container.textContent).not.toContain("Wrong member");
    await press("Pause Design");
    expect(execute).not.toHaveBeenCalled();
    await press("Confirm");
    expect(execute.mock.calls[0]![1]).toEqual({ kind: "member", memberId: "member", shareId: "office-share", generation: 3n, action: "pause" });
  });

  it("checks a provider share code on the selected same-name computer and reuses an unknown decision before removing a member", async () => {
    const { view, read, press, execute } = sharing();
    expect(read).not.toHaveBeenCalled();
    await press("Account sharing");
    expect(view.container.textContent).toContain("Field phone · https://office.example");
    expect(view.container.textContent).toContain("1 pending · 1 member");
    await press("Original plan");
    expect(button(view.container, "Approve Morgan").disabled).toBe(true);
    await press("I compared the code 0041");
    await press("Approve Morgan");
    expect(execute).not.toHaveBeenCalled();
    execute.mockRejectedValueOnce(new Error("lost receipt"));
    await press("Confirm");
    expect(view.container.textContent).toContain("Result unconfirmed.");
    expect(view.container.textContent).not.toContain("Change confirmed.");
    await press("Retry original change");
    expect(execute.mock.calls[0]![0]).toBe(execute.mock.calls[1]![0]);
    expect(execute.mock.calls[1]![1]).toEqual({ kind: "request", requestId: "request", shareId: "office-share", approve: true, pairingCode: "0041" });
    expect(view.container.textContent).not.toContain("Morgan");
    await press("Remove Ava");
    await press("Confirm");
    expect(execute.mock.calls[2]![1]).toEqual({ kind: "member", memberId: "member", shareId: "office-share", generation: 3n, action: "remove" });
    expect(view.container.textContent).not.toContain("Ava");
    expect(read.mock.calls.map(row => row[0])).toEqual([profile.profileId, "office", "office", "office", "office"]);
    await act(async () => { expect(native.hardwareBack?.()).toBe(true); });
    expect(view.container.textContent).toContain("0 pending");
    expect(view.onBack).not.toHaveBeenCalled();
  });

  it("retires provider share approval and code comparison when the selected account changes instance", async () => {
    const { view, read, press, execute } = sharing();
    await press("Account sharing");
    await press("Original plan");
    await press("I compared the code 0041");
    await press("Approve Morgan");
    const original = await read.mock.results[1]!.value as MobileShareReceipt;
    await press("Refresh");
    expect(button(view.container, "Confirm").disabled).toBe(false);
    read.mockResolvedValue({ ...original, providers: [{ ...original.providers[0]!, generation: 2n }] });
    await press("Refresh");
    expect(view.container.textContent).not.toContain("Confirm");
    expect(button(view.container, "Approve Morgan").disabled).toBe(true);
    expect(execute).not.toHaveBeenCalled();
    await press("I compared the code 0041");
    await press("Approve Morgan");
    await press("Confirm");
    expect(execute).toHaveBeenCalledOnce();
  });

  it("discards a private provider share link on replacement without losing the owner's withdrawal action", async () => {
    const { view, read, press, execute } = sharing();
    await press("Account sharing");
    await press("Original plan");
    await press("Create invitation");
    await press("Confirm");
    const current = await read.mock.results[1]!.value as MobileShareReceipt;
    expect(view.container.textContent).toContain("Copy invitation link");
    read.mockResolvedValueOnce({ ...current, providers: [{ ...current.providers[0]!, nodeId: "another-office" }] });
    await press("Refresh");
    expect(view.container.textContent).not.toContain("Copy invitation link");
    await press("Refresh");
    expect(view.container.textContent).not.toContain("Share invitation");
    await press("Revoke invitation 123abcde");
    await press("Confirm");
    expect(execute.mock.calls[1]![1]).toEqual({ kind: "revoke", shareId: "office-share", linkId: "123abcde" });
  });

  it("shows the verified account from the provider share withdrawal while the directory refresh is pending", async () => {
    const { view, read, press, share, execute } = sharing();
    share.invitations = ["123abcde-first", "789fedcb-second"].map(linkId => ({
      $typeName: "joko.v1.ProviderSharingInvitation", linkId, expiresAtMs: BigInt(Date.now() + 180_000)
    }));
    await press("Account sharing");
    await press("Original plan");
    await press("Revoke invitation 123abcde");
    const current = await read.mock.results[1]!.value as MobileShareReceipt;
    const updated = { ...current, shares: [{ ...share, providerName: "Verified account", invitations: share.invitations.slice(1) }] };
    const pending = deferred<MobileShareReceipt>();
    read.mockImplementationOnce(() => pending.promise);
    execute.mockResolvedValueOnce({ updated });
    await press("Confirm");
    expect(share.invitations).toHaveLength(2);
    expect(read).toHaveBeenCalledTimes(3);
    expect(view.container.textContent).toContain("Change confirmed.");
    expect(view.container.textContent).toContain("Verified account");
    expect(view.container.textContent).not.toContain("123abcde");
    expect(button(view.container, "Revoke invitation 789fedcb").disabled).toBe(false);
    await act(async () => pending.resolve({ ...updated, shares: [{ ...updated.shares[0]!, providerName: "Refreshed account" }] }));
    expect(view.container.textContent).toContain("Refreshed account");
    expect(view.container.textContent).not.toContain("123abcde");
    expect(execute).toHaveBeenCalledOnce();
  });

  const captureAccountPress = (container: HTMLElement, label: string) =>
    (button(container, label) as HTMLButtonElement & { __rnPress(): void }).__rnPress;

  it.each(["Confirm", "Dismiss"])("ignores an old %s while confirming another provider share invitation on the same account", async oldAction => {
    const { view, press, share, execute } = sharing();
    share.invitations = ["123abcde-first", "789fedcb-second"].map(linkId => ({
      $typeName: "joko.v1.ProviderSharingInvitation", linkId, expiresAtMs: BigInt(Date.now() + 180_000)
    }));
    await press("Account sharing");
    await press("Original plan");
    await press("Revoke invitation 123abcde");
    const queued = captureAccountPress(view.container, oldAction);
    await press("Dismiss");
    await press("Revoke invitation 789fedcb");
    await act(async () => queued());
    expect(execute).not.toHaveBeenCalled();
    await press("Confirm");
    expect(execute).toHaveBeenCalledOnce();
    expect(execute.mock.calls[0]![1]).toEqual({ kind: "revoke", shareId: "office-share", linkId: "789fedcb-second" });
  });

  it("requires a fresh retry press after each unconfirmed provider share change", async () => {
    const { view, press, execute } = sharing();
    await press("Account sharing");
    await press("Original plan");
    await press("Remove Ava");
    execute.mockRejectedValueOnce(new Error("lost receipt")).mockRejectedValueOnce(new Error("lost retry"));
    for (const [index, label] of ["Confirm", "Retry original change"].entries()) {
      const queued = captureAccountPress(view.container, label);
      await press(label);
      expect(view.container.textContent).toContain("Result unconfirmed.");
      await act(async () => queued());
      expect(execute).toHaveBeenCalledTimes(index + 1);
    }
    await press("Retry original change");
    expect(execute).toHaveBeenCalledTimes(3);
    expect(new Set(execute.mock.calls.map(([id]) => id)).size).toBe(1);
    expect(view.container.textContent).toContain("Change confirmed.");
  });

  it("keeps existing provider share invitations stable and retires each at its exact deadline", async () => {
    vi.useFakeTimers();
    try {
      const { view, press, share, execute } = sharing();
      const expiresAt = Date.now() + 2_350;
      share.invitations = ["123abcde-first", "789fedcb-second"].map((linkId, index) => ({
        $typeName: "joko.v1.ProviderSharingInvitation" as const, linkId, expiresAtMs: BigInt(expiresAt + index * 10_000)
      }));
      await press("Account sharing");
      await press("Original plan");
      const original = view.container.textContent;
      expect(original).toContain("Expires");
      expect(original).not.toContain("seconds left");
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      expect(view.container.textContent).toBe(original);
      await press("Revoke invitation 123abcde");
      await act(async () => vi.advanceTimersByTimeAsync(1_349));
      expect(button(view.container, "Confirm").disabled).toBe(false);
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(view.container.textContent).toContain("The original record has changed.");
      expect(view.container.textContent).not.toContain("Confirm");
      await press("Dismiss");
      expect(view.container.textContent).not.toContain("123abcde");
      expect(view.container.textContent).toContain("Revoke invitation 789fedcb");
      expect(execute).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("rechecks the provider share deadline before confirming when the phone clock advances while timers are suspended", async () => {
    vi.useFakeTimers();
    try {
      const { view, press, share, execute } = sharing();
      const expiresAt = Date.now() + 1_500;
      share.invitations = [{ $typeName: "joko.v1.ProviderSharingInvitation", linkId: "123abcde-first", expiresAtMs: BigInt(expiresAt) }];
      await press("Account sharing");
      await press("Original plan");
      await press("Revoke invitation 123abcde");
      expect(button(view.container, "Confirm").disabled).toBe(false);
      vi.setSystemTime(expiresAt);
      await press("Confirm");
      expect(execute).not.toHaveBeenCalled();
      expect(view.container.textContent).toContain("The original record has changed.");
    } finally { vi.useRealTimers(); }
  });

  it("rounds long provider share invitations up to minutes and switches to seconds in the last hour", async () => {
    vi.useFakeTimers();
    try {
      const { view, press, invitation } = sharing(3_600_001);
      await press("Account sharing"); await press("Original plan"); await press("Create invitation"); await press("Confirm");
      expect(view.container.textContent).toContain("1 hour 1 min left");
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(view.container.textContent).toContain("1 hour left");
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      expect(view.container.textContent).toContain("59:59 left");
      expect(view.container.textContent).not.toContain(invitation.link);
    } finally { vi.useRealTimers(); }
  });

  it("counts down only the private provider share link and retires its sharing controls on expiry", async () => {
    vi.useFakeTimers();
    try {
      const { view, press, invitation, share } = sharing(1_500);
      await press("Account sharing");
      await press("Original plan");
      await press("Create invitation");
      await press("Confirm");
      expect(view.container.textContent).toContain("2 seconds left");
      expect(view.container.textContent).toContain("Copy invitation link");
      expect(view.container.textContent).not.toContain(invitation.link);
      expect(share.invitations[0]?.linkId).toBe(invitation.linkId);
      await act(async () => vi.advanceTimersByTimeAsync(500));
      expect(view.container.textContent).toContain("1 second left");
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      expect(view.container.textContent).not.toContain("Copy invitation link");
      expect(view.container.textContent).not.toContain("Share invitation");
      expect(view.container.textContent).not.toContain("Revoke invitation");
    } finally { vi.useRealTimers(); }
  });

  it("keeps a provider share link private, rechecks copying and refreshes the withdrawn invitation", async () => {
    const { view, read, press, invitation, verifyInvitation, remote, execute } = sharing();
    native.copied.mockClear();
    await press("Account sharing");
    const choices = view.container.querySelectorAll<HTMLButtonElement>('button[aria-label="Choose an account to share"]');
    await act(async () => choices[1]!.click());
    await press("Native · Plan");
    act(() => changeInput(input(view.container, "Your display name"), "Name"));
    await press("Create invitation");
    await press("Confirm");
    expect(execute.mock.calls[0]![1]).toMatchObject({ kind: "issue", name: "Name", provider: { backendId: "node", providerId: "plan" } });
    expect(view.container.textContent).not.toContain(invitation.link);
    const copy = captureAccountPress(view.container, "Copy invitation link");
    const send = captureAccountPress(view.container, "Share invitation");
    await press("Revoke invitation 123abcde");
    await act(async () => copy());
    await press("Dismiss");
    await act(async () => send());
    expect(verifyInvitation).not.toHaveBeenCalled();
    expect(native.copied).not.toHaveBeenCalled();
    verifyInvitation.mockRejectedValueOnce(new Error());
    await press("Copy invitation link");
    expect(native.copied).not.toHaveBeenCalled();
    await press("Copy invitation link");
    expect(native.copied).toHaveBeenCalledExactlyOnceWith(invitation.link);
    await press("Revoke invitation 123abcde");
    await press("Confirm");
    expect(execute.mock.calls[1]![1]).toEqual({ kind: "revoke", shareId: "office-share", linkId: "123abcde" });
    expect(view.container.textContent).not.toContain("Copy invitation link");
    const signal = read.mock.calls.at(-1)![1];
    await act(async () => view.rerender({ state: mobileState({ saved: [profile, { ...remote, credentialState: "missing" }] }) }));
    expect(signal.aborted).toBe(true);
    expect(view.container.textContent).not.toContain("Original plan");
  });

  it("retires a withdrawn provider share request before confirmation and hides the directory from a joined task", async () => {
    const { view, execute, press, share, state } = sharing();
    await press("Account sharing");
    await press("Original plan");
    await press("Reject Morgan");
    share.requests = [];
    await press("Refresh");
    expect(view.container.textContent).toContain("The original record has changed");
    expect(view.container.textContent).not.toContain("Confirm");
    expect(execute).not.toHaveBeenCalled();
    view.rerender({ state: { ...state, taskSource: { kind: "joined", homeOrigin: profile.origin, homeServerId: profile.serverId,
      homeProfileId: profile.profileId, joined: create(JoinedTaskShareSchema) } } });
    expect(view.container.textContent).not.toContain("Account sharing");
    expect(view.container.textContent).not.toContain("Original plan");
  });

  it.each(["en", "zh-CN"] as const)("shows automatic usage from one live ledger, marks the temporary computer and retires a late read (%s)", async locale => {
    const zh = locale === "zh-CN";
    const now = Date.parse("2026-03-16T13:00:00Z");
    vi.useFakeTimers({ now });
    try {
      const usual = { ...profile, profileId: "office", serverId: "office-server", origin: "https://office.example", displayName: "Office" };
      const rememberUsageChoice = vi.fn();
      let offline = false;
      const read = vi.fn<NonNullable<MobileSettingsClient["readComputerUsage"]>>(async (profileId, signal) => {
        const office = profileId === usual.profileId;
        if (office && offline) throw new ConnectError("Offline", Code.Unavailable);
        return { profileId, name: office ? "Primary" : "Spare", receivedAt: now, expiresAt: now + 60_000, isCurrent: () => !signal.aborted,
          partial: false, weekTokens: office ? "92003" : "72101", quotas: [], tokenCard: { profileId, day: "2026-03-16",
            totalTokens: office ? 111n : 222n, generatedAt: office ? now - 1000 : now, receivedAt: now } };
      });
      const client = mobileClient({ readComputerUsage: read, rememberUsageChoice });
      const view = mount({ state: mobileState({ saved: [profile, usual] }), client, locale: { ...readyLocale, effectiveLocale: locale } });
      act(() => button(view.container, zh ? "用量与配额" : "Usage and quotas").click());
      expect(read).not.toHaveBeenCalled();
      const choose = () => button(view.container, zh ? "自动选择电脑" : "Choose automatically").click();
      await act(async () => choose());
      expect(read.mock.calls.map(call => call[2])).toEqual(["automatic", "automatic"]);
      expect(view.container.textContent).toContain("111 · 2026-03-16 UTC");
      expect(view.container.textContent).not.toContain("222 ·");
      expect(view.container.textContent).not.toContain("92003");
      expect(rememberUsageChoice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: usageComputerKey(usual), tokens: "92003" }));
      Object.assign(client, { usageChoice: rememberUsageChoice.mock.calls[0]![0] });
      offline = true;
      await act(async () => choose());
      expect(view.container.textContent).toContain(zh ? "暂时代替" : "Standing in for");
      expect(view.container.textContent).toContain("222 · 2026-03-16 UTC");
      expect(view.container.textContent).not.toContain("111 ·");
      expect(rememberUsageChoice.mock.calls[1]![0].key).toBe(usageComputerKey(usual));
      act(() => vi.advanceTimersByTime(60_000));
      expect(view.container.textContent).not.toContain("222 ·");
      expect(view.container.textContent).toContain(zh ? "快照已过期" : "Snapshot expired");
      offline = false;
      act(choose);
      act(() => button(view.container, zh ? "取消读取" : "Cancel read").click());
      await act(async () => {});
      expect(read.mock.calls.slice(-2).every(call => call[1].aborted)).toBe(true);
      expect(view.container.textContent).not.toContain("111 ·");
      expect(rememberUsageChoice).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it("asks separately to pin, authorize automatic widget usage, and return to the current connection", async () => {
    const remote = { ...profile, profileId: "office", serverId: "office-server", origin: "https://office.example", displayName: "Office" };
    const now = Date.now(), day = new Date(now).toISOString().slice(0, 10);
    const read = vi.fn<NonNullable<MobileSettingsClient["readComputerUsage"]>>(async (profileId, signal) => ({
      profileId, name: "Node", receivedAt: now, expiresAt: now + 60_000, partial: false, isCurrent: () => !signal.aborted,
      tokenCard: { profileId, totalTokens: 42n, day, generatedAt: now, receivedAt: now }, quotas: [] }));
    const saved = [profile, remote];
    const setWidgetUsage = vi.fn<NonNullable<MobileSettingsClient["setWidgetUsage"]>>(async () => undefined);
    const client = mobileClient({ readComputerUsage: read, setWidgetUsage });
    const mounted = mount({ state: mobileState({ saved }), client });
    act(() => button(mounted.container, "Usage and quotas").click());
    await act(async () => button(mounted.container, "Office · https://office.example").click());
    expect(setWidgetUsage).not.toHaveBeenCalled();
    await act(async () => button(mounted.container, "Use only this computer for widgets").click());
    expect(setWidgetUsage).toHaveBeenLastCalledWith({ owner: widgetComputer(profile), mode: "pinned", computers: [widgetComputer(remote)] });
    await act(async () => button(mounted.container, "Choose automatically").click());
    expect(setWidgetUsage).toHaveBeenCalledTimes(1);
    await act(async () => button(mounted.container, "Let widgets choose among these computers").click());
    expect(setWidgetUsage).toHaveBeenLastCalledWith({ owner: widgetComputer(profile), mode: "automatic", computers: saved.map(widgetComputer) });
    mounted.rerender({ state: mobileState({ saved, widgetUsage: setWidgetUsage.mock.calls[1]![0] }) });
    await act(async () => button(mounted.container, "Use current connection").click());
    expect(setWidgetUsage).toHaveBeenLastCalledWith(undefined);
  });

  it.each(["en", "zh-CN"] as const)("retries only the failed usage routes and never enrolls newly paired computers (%s)", async locale => {
    const zh = locale === "zh-CN", retry = zh ? "重试" : "Retry";
    const remote = { ...profile, profileId: "office", serverId: "office-server", origin: "https://office.example", displayName: "Office" };
    const extra = { ...profile, profileId: "new", serverId: "new-server", origin: "https://new.example" };
    let failed = new Set([remote.profileId]);
    const read = vi.fn<NonNullable<MobileSettingsClient["readComputerUsage"]>>(async (profileId, signal) => {
      if (failed.has(profileId)) throw new Error("private diagnostic");
      const now = Date.now();
      return { profileId, name: "Verified " + profileId, receivedAt: now, expiresAt: now + 60_000, partial: false, isCurrent: () => !signal.aborted,
        tokenCard: { profileId, totalTokens: 73n, day: new Date(now).toISOString().slice(0, 10), generatedAt: now, receivedAt: now }, quotas: [] };
    });
    const client = mobileClient({ readComputerUsage: read });
    const view = mount({ state: mobileState({ saved: [profile, remote] }), client, locale: { ...readyLocale, effectiveLocale: locale } });
    act(() => button(view.container, zh ? "用量与配额" : "Usage and quotas").click());
    await act(async () => button(view.container, zh ? "所有已配对电脑" : "All paired computers").click());
    expect(view.container.textContent).not.toContain("private diagnostic");
    const retained = read.mock.calls[0]![1];
    failed.clear();
    await act(async () => button(view.container, retry + " · Office · https://office.example").click());
    expect(read.mock.calls.map(call => call[0])).toEqual([profile.profileId, remote.profileId, remote.profileId]);
    expect(retained.aborted).toBe(false);
    expect(view.container.textContent).toContain("Verified office");
    failed = new Set([profile.profileId, remote.profileId]);
    await act(async () => button(view.container, zh ? "自动选择电脑" : "Choose automatically").click());
    view.rerender({ state: mobileState({ saved: [profile, remote, extra] }) });
    failed.clear();
    await act(async () => button(view.container, retry).click());
    expect(read.mock.calls.slice(5).map(call => [call[0], call[2]])).toEqual([[profile.profileId, "automatic"], [remote.profileId, "automatic"]]);
    expect(view.container.textContent).toContain("73 ·");
    failed.add(remote.profileId);
    await act(async () => button(view.container, "Office · https://office.example").click());
    view.rerender({ state: mobileState({ saved: [profile, { ...remote, entryId: "new" }] }) });
    expect(view.container.textContent).not.toContain(retry);
    expect(read).toHaveBeenCalledTimes(8);
  });

  it("only reads the tapped saved computer from Settings and clears its single-source tokens and quotas on replacement", async () => {
    const remote = { ...profile, profileId: "office", serverId: "office-server", origin: "https://office.example", displayName: "Office" };
    const now = Date.now(), day = new Date(now).toISOString().slice(0, 10);
    const read = vi.fn<NonNullable<MobileSettingsClient["readComputerUsage"]>>(async (profileId, signal) => ({
      profileId, name: "Office node", receivedAt: now, expiresAt: now + 60_000, partial: false, isCurrent: () => !signal.aborted,
      tokenCard: { profileId, totalTokens: 9_007_199_254_740_999n, day, generatedAt: now, receivedAt: now },
      quotas: [{ backendId: "native", providerId: "account", name: "Plan", usage: create(ProviderAccountUsageSnapshotSchema, {
        providerId: "account", observedAt: { seconds: BigInt(Math.floor(now / 1000)) }, primaryWindow: { usedPercent: 21 }
      }) }]
    }));
    const mounted = mount({ state: mobileState({ saved: [profile, remote] }), client: mobileClient({ readComputerUsage: read }) });
    act(() => button(mounted.container, "Usage and quotas").click());
    expect(read).not.toHaveBeenCalled();
    await act(async () => button(mounted.container, "Office · https://office.example").click());
    expect(read).toHaveBeenCalledExactlyOnceWith("office", expect.any(AbortSignal));
    expect(mounted.container.textContent).toContain("Office node");
    expect(mounted.container.textContent).toContain("9007199254740999 · " + day + " UTC");
    expect(mounted.container.textContent).toContain("79% remaining");
    mounted.rerender({ state: mobileState({ saved: [profile, { ...remote, entryId: "changed" }] }) });
    expect(mounted.container.textContent).not.toContain("9007199254740999");
    expect(mounted.container.textContent).not.toContain("79% remaining");
    expect(read.mock.calls[0]![1].aborted).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
    act(() => { expect(native.hardwareBack?.()).toBe(true); });
    expect(mounted.container.textContent).toContain("Connection settings");
    expect(mounted.onBack).not.toHaveBeenCalled();
  });

  it.each(["en", "zh-CN"] as const)("shows model counts only for the chosen Token card without merging or fetching a second ledger (%s)", async locale => {
    const now = Date.parse("2026-03-16T13:00:00Z");
    vi.useFakeTimers({ now });
    try {
      const zh = locale === "zh-CN";
      const office = { ...profile, profileId: "office", displayName: "Office", serverId: "office-server", origin: "https://office.example" };
      let incomplete = false;
      const read = vi.fn<NonNullable<MobileSettingsClient["readComputerUsage"]>>(async (profileId, signal) => {
        const remote = profileId === office.profileId;
        const day = "2026-03-16", key = "receipt:" + profileId;
        const counts = remote ? [7n, 5n, 4n, 3n, 1n] : [9_007_199_254_740_992n, 1n];
        const history = create(UsageHistorySchema, {
          generatedAt: { seconds: BigInt(now / 1000 - (remote ? 0 : 1)) },
          days: [{ day, usage: { totalTokens: remote ? 20n : 9_007_199_254_740_993n } }],
          modelDaily: counts.slice(0, remote && incomplete ? -1 : counts.length).map((totalTokens, index) => ({
            day, backendId: "native", model: { providerId: "provider", modelId: (remote ? "Office-" : "Local-") + index },
            usage: { totalTokens }
          }))
        });
        const { tokenCard } = mobileComputerUsage([{ profileId, source: { key, providers: [] } }],
          new Map([[profileId, { sourceKey: key, receivedAt: now, history }]]), now, profileId);
        return { profileId, name: profileId, receivedAt: now, expiresAt: now + 60_000, partial: false,
          isCurrent: () => !signal.aborted, tokenCard, quotas: [] };
      });
      const view = mount({ state: mobileState({ saved: [profile, office] }), client: mobileClient({ readComputerUsage: read }),
        locale: { ...readyLocale, effectiveLocale: locale } });
      const all = zh ? "所有已配对电脑" : "All paired computers";
      const heading = zh ? "今日各模型用量" : "Today’s tokens by model";
      act(() => button(view.container, zh ? "用量与配额" : "Usage and quotas").click());
      await act(async () => button(view.container, all).click());
      expect(view.container.textContent).toContain(heading);
      expect(view.container.textContent).toContain("35%Office-0 · 7");
      expect(view.container.textContent).toContain("native · provider");
      expect(view.container.textContent).toContain(zh ? "20%其他模型 · 4" : "20%Other models · 4");
      expect(view.container.textContent).not.toContain("Office-3");
      expect(view.container.textContent).not.toContain("Local-");
      await act(async () => button(view.container, "Field phone · " + profile.origin).click());
      expect(view.container.textContent).toContain(">99%Local-0 · 9007199254740992");
      expect(view.container.textContent).toContain("<1%Local-1 · 1");
      expect(view.container.textContent).not.toContain("Office-0");
      incomplete = true;
      await act(async () => button(view.container, all).click());
      expect(view.container.textContent).toContain("20 · 2026-03-16 UTC");
      expect(view.container.textContent).not.toContain(heading);
      expect(view.container.textContent).not.toContain("Local-");
      expect(view.container.textContent).not.toContain("Office-0");
      expect(read.mock.calls.map(([id]) => id)).toEqual([profile.profileId, office.profileId, profile.profileId, profile.profileId, office.profileId]);
    } finally { vi.useRealTimers(); }
  });

  it("shows one copy of each shared quota and keeps revoked revisions hidden through expiry and computer switches", async () => {
    const now = Date.parse("2026-03-16T13:00:00Z"), day = "2026-03-16";
    vi.useFakeTimers({ now });
    try {
      const computer = (id: string, name: string) => ({ ...profile, profileId: id, serverId: id, displayName: name, origin: `https://${id}.example` });
      const office = computer("office", "Office"), shop = computer("shop", "Workshop"), offline = computer("offline", "Offline");
      let quotaDisabled = false, fieldRevision = 7n;
      const read = vi.fn<NonNullable<MobileSettingsClient["readComputerUsage"]>>(async (profileId, signal) => {
        if (profileId === offline.profileId) throw new ConnectError("Unreachable", Code.Unavailable);
        const fromOffice = profileId === office.profileId, independent = profileId === shop.profileId;
        const disabled = fromOffice && quotaDisabled;
        const accessRevision = profileId === profile.profileId ? fieldRevision : disabled ? 8n : 7n;
        const key = "receipt:" + profileId;
        const grant = create(ProviderSharingReceivedSchema, { hostOrigin: "https://source.example", hostServerId: "source",
          shareId: independent ? "separate-plan" : "forwarded-plan", joinId: "join-" + profileId, memberId: "member-" + profileId,
          generation: 1n, accessRevision, state: "active", visibility: { quota: !disabled },
          backendId: "shared-" + profileId, nativeBackendId: "pi", providerId: "account", providerName: "Example plan" });
        const time = now - (fromOffice ? 1_000 : 3_000);
        const shared = disabled ? [] : [{ grant, insights: create(ProviderSharingInsightsSchema, { visibility: { quota: true }, quotaStatus: "ready",
          accounts: [{ state: "ready", usage: { providerId: "account", observedAt: { seconds: BigInt(time / 1000) },
            primaryWindow: { usedPercent: fromOffice ? 26 : independent ? 13 : 55 } } }] }) }];
        const tokenCard = independent ? undefined : { profileId, day, generatedAt: time, receivedAt: now, totalTokens: fromOffice ? 20n : 8n };
        return { profileId, name: profileId, receivedAt: now, expiresAt: now + (disabled ? 1_000 : 60_000), partial: false, tokenCard, quotas: [],
          isCurrent: () => !signal.aborted,
          sharedQuota: { computer: { profileId, source: { key, providers: [] }, receivedShares: [grant] },
            snapshot: { sourceKey: key, receivedAt: now, shared } } };
      });
      const mounted = mount({ state: mobileState({ saved: [profile, office, shop, offline] }), client: mobileClient({ readComputerUsage: read }) });
      act(() => button(mounted.container, "Usage and quotas").click());
      await act(async () => button(mounted.container, "All paired computers").click());
      expect(mounted.container.textContent).toContain("74% remaining");
      expect(mounted.container.textContent).toContain("87% remaining");
      expect(mounted.container.textContent).toContain("20 · " + day + " UTC");
      expect(mounted.container.textContent).toContain("Offline or unreachable.");
      expect(mounted.container.textContent).not.toContain("45% remaining");
      await act(async () => button(mounted.container, "Field phone · " + profile.origin).click());
      expect(mounted.container.textContent).toContain("45% remaining");
      expect(mounted.container.textContent).not.toContain("74% remaining");
      quotaDisabled = true;
      await act(async () => button(mounted.container, "All paired computers").click());
      expect(mounted.container.textContent).not.toContain("45% remaining");
      expect(mounted.container.textContent).not.toContain("74% remaining");
      expect(mounted.container.textContent).toContain("87% remaining");
      // Office observed revision 8. Expiring its row or selecting a lagging
      // computer must not make the revoked plan visible again.
      await act(async () => { vi.advanceTimersByTime(1_000); });
      expect(mounted.container.textContent).not.toContain("45% remaining");
      expect(mounted.container.textContent).toContain("87% remaining");
      const field = () => button(mounted.container, "Field phone · " + profile.origin).click();
      await act(async () => field());
      expect(mounted.container.textContent).not.toContain("45% remaining");
      fieldRevision = 8n;
      await act(async () => field());
      expect(mounted.container.textContent).not.toContain("45% remaining");
      fieldRevision = 9n;
      await act(async () => field());
      expect(mounted.container.textContent).toContain("45% remaining");
    } finally { vi.useRealTimers(); }
  });

  it("does not restore cancelled or revoked late usage after returning to the foreground", async () => {
    const finish: (() => void)[] = [];
    const read = vi.fn<NonNullable<MobileSettingsClient["readComputerUsage"]>>((profileId) => new Promise(resolve => {
      finish.push(() => resolve({ profileId, name: "Retired computer", receivedAt: Date.now(), expiresAt: Date.now() + 60_000, partial: false,
        tokenCard: undefined, quotas: [], isCurrent: () => true }));
    }));
    const mounted = mount({ client: mobileClient({ readComputerUsage: read }), locale: { ...readyLocale, effectiveLocale: "zh-CN" } });
    act(() => button(mounted.container, "用量与配额").click());
    const select = () => act(() => button(mounted.container, "Field phone · " + profile.origin).click());
    select();
    act(() => button(mounted.container, "取消读取").click());
    select();
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => finish.shift()!());
    expect(read).toHaveBeenCalledTimes(2);
    expect(mounted.container.textContent).not.toContain("Retired computer");
    mounted.rerender({ foreground: false });
    mounted.rerender({ foreground: true });
    select();
    mounted.rerender({ state: mobileState({ saved: [{ ...profile, credentialState: "missing" }] }) });
    expect(read.mock.calls.map(call => call[1].aborted)).toEqual([true, true, true]);
    await act(async () => { for (const resolve of finish) resolve(); });
    expect(mounted.container.textContent).not.toContain("Retired computer");
    expect(mounted.container.textContent).toContain("没有可用的配对电脑。");
    expect(read).toHaveBeenCalledTimes(3);
  });

  function delayedUsage(saved: SavedMobileConnection[], limits = new Map<string, ProviderAccountUsageSnapshot>()) {
    type Read = NonNullable<MobileSettingsClient["readComputerUsage"]>;
    const pending: { id: string; signal: AbortSignal; finish: (tokens: bigint, age: number, ttl?: number) => void; offline: () => void }[] = [];
    const read = vi.fn<Read>((id, signal) => new Promise<Awaited<ReturnType<Read>>>((resolve, reject) => {
      // Deliberately ignore cancellation to test late replies rather than a cooperative mock.
      pending.push({ id, signal, offline: () => reject(new ConnectError("Offline", Code.Unavailable)),
        finish: (tokens, age, ttl = 60_000) => {
          const receivedAt = Date.now(), generatedAt = receivedAt - age;
          resolve({ profileId: id, name: "Node " + id, receivedAt, expiresAt: receivedAt + ttl, partial: false, isCurrent: () => true,
            tokenCard: { profileId: id, totalTokens: tokens, day: new Date(generatedAt).toISOString().slice(0, 10), generatedAt, receivedAt },
            quotas: [{ backendId: "same", providerId: "same", name: "Limit " + id, usage: limits.get(id) ?? create(ProviderAccountUsageSnapshotSchema, {
              providerId: "same", observedAt: { seconds: BigInt(Math.floor(receivedAt / 1000)) }, primaryWindow: { usedPercent: 21 }
            }) }] });
        } });
    }));
    const mounted = mount({ state: mobileState({ saved }), client: mobileClient({ readComputerUsage: read }) });
    act(() => button(mounted.container, "Usage and quotas").click());
    expect(read).not.toHaveBeenCalled();
    act(() => button(mounted.container, "All paired computers").click());
    return { ...mounted, pending, ids: () => pending.map(item => item.id) };
  }

  it("limits explicit all-computer reads to two origins, cancels one independently and never adds ledgers or merges ordinary limits", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-03-16T13:00:00Z") });
    try {
      const second = { ...profile, profileId: "second", displayName: "Second phone", deviceId: "second-device", connectionId: "second-connection" };
      const office = { ...profile, profileId: "office", origin: "https://office.example" };
      const laptop = { ...profile, profileId: "laptop", origin: "https://laptop.example" };
      const view = delayedUsage([profile, second, office, laptop]);
      expect(view.ids()).toEqual([profile.profileId, "office"]);
      act(() => button(view.container, "Cancel read · Field phone · " + profile.origin).click());
      expect(view.pending[0]!.signal.aborted).toBe(true);
      expect(view.pending[1]!.signal.aborted).toBe(false);
      await act(async () => view.pending[1]!.finish(222n, 5000));
      expect(view.ids()).toEqual([profile.profileId, "office", "laptop"]);
      await act(async () => view.pending[0]!.finish(111n, 0));
      expect(view.ids()).toEqual([profile.profileId, "office", "laptop", "second"]);
      await act(async () => { view.pending[2]!.offline(); view.pending[3]!.finish(333n, 1000); });
      const text = view.container.textContent!;
      expect(text).toContain("333 · 2026-03-16 UTC");
      expect(text).not.toContain("555 ·"); expect(text).not.toContain("222 ·");
      expect(text).not.toContain("Limit " + profile.profileId);
      expect(text).toContain("Limit second"); expect(text).toContain("Limit office");
      expect(text).toContain("Offline or unreachable");
      expect(view.pending[1]!.signal.aborted).toBe(false);
      view.rerender({ state: mobileState({ saved: [profile, { ...second, credentialState: "missing" }, office, laptop] }) });
      expect(view.container.textContent).toContain("222 · 2026-03-16 UTC");
      expect(view.container.textContent).not.toContain("Limit second");
      expect(view.pending[3]!.signal.aborted).toBe(true);
      expect(view.pending[1]!.signal.aborted).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it.each(["switch", "leave"] as const)("expires visible quota facts without rereading the ledger and clears the timer on %s", async retirement => {
    const now = Date.parse("2026-03-16T13:00:00Z");
    vi.useFakeTimers({ now });
    try {
      const office = { ...profile, profileId: "office", serverId: "office-server", origin: "https://office.example" };
      const saved = [profile, office];
      const at = (seconds: number) => ({ seconds: BigInt(now / 1000 + seconds) });
      const usage = create(ProviderAccountUsageSnapshotSchema, {
        providerId: "same", observedAt: at(0),
        primaryWindow: { usedPercent: 11, resetAt: at(1) },
        secondaryWindow: { usedPercent: 36, resetAt: at(5) },
        resetCredits: { availableCount: 3, earliestExpiryAt: at(2) }
      });
      const view = delayedUsage(saved, new Map([[profile.profileId, usage]]));
      const baseline = vi.getTimerCount();
      await act(async () => { view.pending[0]!.finish(211n, 0); view.pending[1]!.finish(322n, 1000); });
      const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
      advance(999);
      expect(view.container.textContent).toContain("89% remaining");
      expect(vi.getTimerCount()).toBe(baseline + 3); // Two receipt expiries and one nearest quota deadline.
      advance(1);
      expect(view.container.textContent).not.toContain("89% remaining");
      expect(view.container.textContent).toContain("211 · 2026-03-16 UTC");
      advance(999);
      expect(view.container.textContent).toContain("Reset credits: 3");
      advance(1);
      expect(view.container.textContent).not.toContain("Reset credits: 3");
      expect(view.container.textContent).toContain("64% remaining");
      expect(view.container.textContent).toContain("79% remaining");
      expect(view.container.textContent).toContain("211 · 2026-03-16 UTC");
      expect(view.pending.map(row => row.signal.aborted)).toEqual([false, false]);

      if (retirement === "switch") view.rerender({ state: mobileState({ saved, status: "connecting",
        activeProfileId: office.profileId, origin: office.origin, node: undefined, owner: undefined }) });
      else act(() => button(view.container, "Back to Settings").click());
      expect(view.pending.map(row => row.signal.aborted)).toEqual([true, true]);
      expect(vi.getTimerCount()).toBe(baseline);
      advance(60_000);
      expect(view.container.textContent).not.toContain("211 ·");
      expect(view.ids()).toEqual([profile.profileId, office.profileId]);
    } finally { vi.useRealTimers(); }
  });

  it("retires completed and pending usage when the active device is revoked without changing saved routes", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-03-16T13:00:00Z") });
    try {
      const office = { ...profile, profileId: "office", serverId: "office-server", origin: "https://office.example" };
      const saved = [profile, office];
      const state = mobileState({ saved });
      const view = delayedUsage(saved);
      expect(view.ids()).toEqual([profile.profileId, office.profileId]);
      await act(async () => view.pending[0]!.finish(211n, 0));
      expect(view.container.textContent).toContain("211 · 2026-03-16 UTC");
      expect(view.container.textContent).toContain("Limit " + profile.profileId);
      expect(view.pending.map(read => read.signal.aborted)).toEqual([false, false]);

      const expectRetired = () => {
        expect(view.pending.map(read => read.signal.aborted)).toEqual([true, true]);
        expect(view.container.textContent).not.toContain("211 ·");
        expect(view.container.textContent).not.toContain("322 ·");
        expect(view.container.textContent).not.toContain("Limit " + profile.profileId);
        expect(view.container.textContent).not.toContain("Limit office");
      };
      const revoked = create(DeviceSchema, { ...device, revoked: true });
      view.rerender({ state: { ...state, owner: create(SnapshotSchema, { ...state.owner!, devices: [revoked] }) } });
      expectRetired();
      view.rerender({ state });
      expectRetired();
      await act(async () => view.pending[1]!.finish(322n, 0));
      expectRetired();
      expect(view.ids()).toEqual([profile.profileId, office.profileId]);
    } finally { vi.useRealTimers(); }
  });

  it("holds the original origin until a cancelled all-computer read settles before starting a same-origin selection", async () => {
    const second = { ...profile, profileId: "second", displayName: "Second phone", deviceId: "second-device", connectionId: "second-connection" };
    const office = { ...profile, profileId: "office", origin: "https://office.example" };
    const view = delayedUsage([profile, second, office]);
    expect(view.ids()).toEqual([profile.profileId, "office"]);
    act(() => button(view.container, "Second phone · " + profile.origin).click());
    expect(view.pending.map(call => call.signal.aborted)).toEqual([true, true]);
    await act(async () => view.pending[1]!.finish(222n, 0));
    expect(view.ids()).toEqual([profile.profileId, "office"]);
    expect(view.container.textContent).not.toContain("Limit office");
    await act(async () => view.pending[0]!.finish(111n, 0));
    expect(view.ids()).toEqual([profile.profileId, "office", "second"]);
    expect(view.container.textContent).not.toContain("Limit " + profile.profileId);
    expect(view.container.textContent).not.toContain("111 ·");
    await act(async () => view.pending[2]!.finish(333n, 0));
    expect(view.container.textContent).toContain("333 ·");
    expect(view.container.textContent).toContain("Limit second");
  });

  it("freezes the tapped routes, expires one snapshot at a time and ignores replies across a switch to a single computer", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-03-16T13:00:00Z") });
    try {
      const office = { ...profile, profileId: "office", origin: "https://office.example" };
      const queued = { ...profile, profileId: "queued", origin: "https://queued.example" };
      const late = { ...profile, profileId: "late", origin: "https://late.example" };
      const view = delayedUsage([profile, office, queued, late]);
      view.rerender({ state: mobileState({ saved: [profile, office, { ...queued, entryId: "replacement" }, late,
        { ...profile, profileId: "new", origin: "https://new.example" }] }) });
      await act(async () => { view.pending[0]!.finish(77n, 5000); view.pending[1]!.finish(0n, 1000, 1000); });
      expect(view.ids()).toEqual([profile.profileId, "office", "late"]);
      expect(view.container.textContent).toContain("0 · 2026-03-16 UTC");
      await act(async () => { vi.advanceTimersByTime(1000); });
      expect(view.container.textContent).toContain("77 · 2026-03-16 UTC");
      expect(view.container.textContent).not.toContain("Limit office");
      act(() => button(view.container, "Field phone · " + profile.origin).click());
      expect(view.pending[2]!.signal.aborted).toBe(true);
      expect(view.container.textContent).not.toContain("77 ·");
      await act(async () => { view.pending[2]!.finish(444n, 0); view.pending[3]!.finish(88n, 0); });
      expect(view.container.textContent).toContain("88 · 2026-03-16 UTC");
      expect(view.container.textContent).not.toContain("Limit late");
      expect(view.ids()).toEqual([profile.profileId, "office", "late", profile.profileId]);
    } finally { vi.useRealTimers(); }
  });

  it("renders exact node/device/about identity, changes theme, copies ID, and navigates", async () => {
    const mounted = mount();

    expect(mounted.container.textContent).toContain("Joko studio");
    expect(mounted.container.textContent).toContain("Field phone");
    expect(mounted.container.textContent).toContain(profile.deviceId);
    expect(mounted.container.textContent).toContain("1.4.0");
    expect(mounted.container.textContent).toContain("joko.v1");
    expect(mounted.container.textContent).toContain("0.1.0-test");

    act(() => button(mounted.container, "Voice input").click());
    expect(mounted.container.textContent).toContain("The node stores dictionary terms and vocabulary evidence.");
    act(() => button(mounted.container, "Back to Voice input").click());
    expect(mounted.container.textContent).toContain("Settings");

    await act(async () => button(mounted.container, "Dark appearance").click());
    expect(mounted.onThemeChange).toHaveBeenCalledWith("dark");
    act(() => button(mounted.container, "Connection settings").click());
    act(() => button(mounted.container, "All devices").click());
    act(() => button(mounted.container, "Back to Joko").click());
    expect(mounted.onConnections).toHaveBeenCalledTimes(1);
    expect(mounted.onDevices).toHaveBeenCalledTimes(1);
    expect(mounted.onBack).toHaveBeenCalledTimes(1);

    await act(async () => button(mounted.container, "Copy device ID").click());
    expect(native.copied).toHaveBeenCalledWith(profile.deviceId);
    expect(mounted.container.textContent).toContain("Device ID copied.");
  });

  it("offers only the product languages and rerenders after a confirmed change", async () => {
    const mounted = mount();
    for (const label of ["System", "English", "简体中文"]) expect(button(mounted.container, label)).not.toBeNull();
    for (const label of ["繁體中文", "日本語", "한국어"]) {
      expect(mounted.container.querySelector(`[role="radio"][aria-label="${label}"]`)).toBeNull();
    }

    await act(async () => button(mounted.container, "简体中文").click());
    expect(mounted.onLocaleChange).toHaveBeenCalledWith("zh-CN");

    mounted.rerender({ locale: { status: "ready", preference: "zh-CN", effectiveLocale: "zh-CN", saving: false } });
    expect(mounted.container.textContent).toContain("设置");
    expect(mounted.container.textContent).toContain("语言");
    expect(mounted.container.textContent).toContain("本地诊断");
    expect(button(mounted.container, "简体中文").getAttribute("aria-checked")).toBe("true");

    mounted.rerender({ locale: { status: "ready", preference: "zh-CN", effectiveLocale: "zh-CN", saving: true } });
    for (const label of ["跟随系统", "English", "简体中文"]) {
      expect(button(mounted.container, label).disabled).toBe(true);
    }
  });

  it("mounts current update identity and routes channel and manual checks through the update owner", async () => {
    const mounted = mount();
    expect(mounted.container.textContent).toContain("Updates");
    expect(mounted.container.textContent).toContain("runtime-test");
    expect(mounted.container.textContent).toContain("12345678");
    await act(async () => button(mounted.container, "Beta").click());
    await act(async () => button(mounted.container, "Check for updates").click());
    expect(mounted.onChannelChange).toHaveBeenCalledWith("beta");
    expect(mounted.onCheck).toHaveBeenCalledOnce();

    mounted.rerender({ updates: { ...readyUpdates, manualOutcome: "up-to-date" } });
    expect(mounted.container.textContent).toContain("Joko is up to date.");
  });

  it("keeps offline and background identity visible while device mutations and receipts are read-only", () => {
    const pending = {
      operationId: "operation-rename",
      connectionId: profile.connectionId,
      kind: "device-rename" as const,
      targetDeviceId: profile.deviceId,
      state: "unknown" as const
    };
    const mounted = mount({ state: mobileState({ status: "offline", pending: [pending], offlineSnapshotAt: 1_000 }) });

    expect(mounted.container.textContent).toContain("Showing the last verified device identity");
    expect(button(mounted.container, "Rename this phone").disabled).toBe(true);
    expect(button(mounted.container, "Check status").disabled).toBe(true);
    expect(button(mounted.container, "Verify and clear").disabled).toBe(true);

    mounted.rerender({ state: mobileState(), foreground: false });
    expect(mounted.container.textContent).toContain("Background · read-only");
    expect(button(mounted.container, "Rename this phone").disabled).toBe(true);
  });

  it("keeps diagnostics in Developer and confirms toggle, export, clear, and secondary-page back actions", async () => {
    const mounted = mount();
    expect(mounted.container.textContent).not.toContain("Message text, files, paths");
    expect(mounted.container.querySelector('[aria-label="Local diagnostics"]')).toBeNull();
    act(() => button(mounted.container, "Developer").click());

    act(() => button(mounted.container, "Local diagnostics").click());
    expect(mounted.container.textContent).toContain("Message text, files, paths, IDs, credentials, raw errors, audio, and transcripts are never included.");

    await act(async () => input(mounted.container, "Record local diagnostics").click());
    expect(mounted.onDiagnosticsEnabledChange).toHaveBeenCalledWith(true);
    await act(async () => button(mounted.container, "Export diagnostics").click());
    expect(mounted.onDiagnosticsExport).toHaveBeenCalledOnce();

    mounted.rerender({ diagnostics: { ...readyDiagnostics, enabled: true, eventCount: 2 } });
    act(() => button(mounted.container, "Clear diagnostics").click());
    expect(native.alert).toHaveBeenCalledWith(
      "Clear local diagnostics?",
      expect.stringContaining("permanently removes"),
      expect.any(Array)
    );
    const actions = native.alert.mock.calls.at(-1)?.[2] as Array<{ text: string; onPress?: () => void }>;
    await act(async () => actions.find((action) => action.text === "Clear")?.onPress?.());
    expect(mounted.onDiagnosticsClear).toHaveBeenCalledOnce();
    expect(mounted.container.textContent).toContain("Local diagnostics cleared.");
    expect(mounted.container.textContent).not.toContain("Upload diagnostics");
    act(() => button(mounted.container, "Back to Settings").click());
    expect(mounted.container.querySelector('[aria-label="Local diagnostics"]')).toBeNull();
    expect(button(mounted.container, "Developer")).toBeDefined();
    act(() => button(mounted.container, "Developer").click());
    act(() => expect(native.hardwareBack?.()).toBe(true));
    expect(mounted.container.querySelector('[aria-label="Local diagnostics"]')).toBeNull();
  });

  it("protects a dirty rename draft and blocks closing or duplicate saves while one request is in flight", async () => {
    const flight = deferred<boolean>();
    const client = mobileClient({ renameCurrentDevice: vi.fn(() => flight.promise) });
    const mounted = mount({ client });
    act(() => button(mounted.container, "Rename this phone").click());
    act(() => changeInput(input(mounted.container, "Device name"), "  Field phone two  "));

    act(() => button(mounted.container, "Back to Settings").click());
    expect(native.alert).toHaveBeenCalledWith(
      "Discard device name changes?",
      expect.stringContaining("not been saved"),
      expect.any(Array)
    );
    expect(input(mounted.container, "Device name").value).toBe("  Field phone two  ");

    await act(async () => button(mounted.container, "Save name").click());
    expect(client.renameCurrentDevice).toHaveBeenCalledWith(profile.deviceId, "Field phone two");
    expect(client.renameCurrentDevice).toHaveBeenCalledTimes(1);
    expect(button(mounted.container, "Back to Settings").disabled).toBe(true);
    expect(input(mounted.container, "Device name").disabled).toBe(true);
    expect(native.hardwareBack?.()).toBe(true);
    expect(client.renameCurrentDevice).toHaveBeenCalledTimes(1);

    await act(async () => flight.resolve(true));
    expect(mounted.container.textContent).toContain("Device name saved.");
    expect(mounted.container.querySelector('input[aria-label="Device name"]')).toBeNull();
  });

  it("retains the draft for an unknown result without replay and retires it when ownership changes", async () => {
    const client = mobileClient({ renameCurrentDevice: vi.fn(async () => false) });
    const mounted = mount({ client });
    act(() => button(mounted.container, "Rename this phone").click());
    act(() => changeInput(input(mounted.container, "Device name"), "Private phone"));
    await act(async () => button(mounted.container, "Save name").click());

    expect(mounted.container.textContent).toContain("operation receipt was retained");
    expect(input(mounted.container, "Device name").value).toBe("Private phone");
    expect(button(mounted.container, "Save name").disabled).toBe(true);
    act(() => button(mounted.container, "Save name").click());
    expect(client.renameCurrentDevice).toHaveBeenCalledTimes(1);

    mounted.rerender({ state: mobileState({ activeProfileId: "another-profile" }) });
    expect(mounted.container.querySelector('input[aria-label="Device name"]')).toBeNull();
    expect(mounted.container.textContent).toContain("unfinished device-name draft was retired");
    expect(client.renameCurrentDevice).toHaveBeenCalledTimes(1);
  });

  it("lets the current default name become an explicit manual override", async () => {
    const defaultDevice = create(DeviceSchema, {
      ...device, displayName: device.defaultDisplayName, manualDisplayName: undefined
    });
    const state = mobileState();
    const client = mobileClient();
    const mounted = mount({ client, state: { ...state,
      owner: create(SnapshotSchema, { ...state.owner!, devices: [defaultDevice] }) } });
    act(() => button(mounted.container, "Rename this phone").click());
    expect(input(mounted.container, "Device name").value).toBe("Native phone");
    expect(button(mounted.container, "Save name").disabled).toBe(false);
    expect(button(mounted.container, "Restore default name").disabled).toBe(true);
    await act(async () => button(mounted.container, "Save name").click());
    expect(client.renameCurrentDevice).toHaveBeenCalledWith(profile.deviceId, "Native phone");
  });

  it("restores a same-value manual override and keeps the editor on the authoritative default name", async () => {
    const sameName = create(DeviceSchema, { ...device, displayName: "Native phone", manualDisplayName: "Native phone" });
    const restored = create(DeviceSchema, { ...sameName, manualDisplayName: undefined });
    const state = mobileState();
    const client = mobileClient({ resetCurrentDevice: vi.fn(async () => restored) });
    const mounted = mount({ client, state: { ...state,
      owner: create(SnapshotSchema, { ...state.owner!, devices: [sameName] }) } });
    act(() => button(mounted.container, "Rename this phone").click());
    expect(button(mounted.container, "Save name").disabled).toBe(true);
    expect(button(mounted.container, "Restore default name").disabled).toBe(false);
    await act(async () => button(mounted.container, "Restore default name").click());
    expect(client.resetCurrentDevice).toHaveBeenCalledWith(profile.deviceId);
    expect(input(mounted.container, "Device name").value).toBe("Native phone");
    expect(mounted.container.textContent).toContain("Default device name restored.");
    mounted.rerender({ state: { ...state, owner: create(SnapshotSchema, { ...state.owner!, devices: [restored] }) } });
    expect(button(mounted.container, "Restore default name").disabled).toBe(true);
    expect(button(mounted.container, "Save name").disabled).toBe(false);
  });

  it("shares the name mutation flight while restoring and uses the returned name instead of the old draft", async () => {
    const restored = create(DeviceSchema, {
      ...device, defaultDisplayName: "Newest native phone", displayName: "Newest native phone", manualDisplayName: undefined
    });
    const flight = deferred<typeof restored | undefined>();
    const client = mobileClient({ resetCurrentDevice: vi.fn(() => flight.promise) });
    const mounted = mount({ client });
    act(() => button(mounted.container, "Rename this phone").click());
    act(() => changeInput(input(mounted.container, "Device name"), "Unsent draft"));
    await act(async () => button(mounted.container, "Restore default name").click());
    expect(client.resetCurrentDevice).toHaveBeenCalledOnce();
    expect(button(mounted.container, "Restore default name").disabled).toBe(true);
    expect(button(mounted.container, "Saving…").disabled).toBe(true);
    expect(button(mounted.container, "Back to Settings").disabled).toBe(true);
    expect(input(mounted.container, "Device name").disabled).toBe(true);
    expect(native.hardwareBack?.()).toBe(true);
    act(() => button(mounted.container, "Restore default name").click());
    expect(client.resetCurrentDevice).toHaveBeenCalledOnce();
    expect(client.renameCurrentDevice).not.toHaveBeenCalled();
    await act(async () => flight.resolve(restored));
    expect(input(mounted.container, "Device name").value).toBe("Newest native phone");
    expect(mounted.container.textContent).toContain("Default device name restored.");
  });

  it("keeps the edited draft when restoring is rejected", async () => {
    const client = mobileClient({ resetCurrentDevice: vi.fn(async () => { throw new Error("Device changed. Try again."); }) });
    const mounted = mount({ client });
    act(() => button(mounted.container, "Rename this phone").click());
    act(() => changeInput(input(mounted.container, "Device name"), "Unsent draft"));
    await act(async () => button(mounted.container, "Restore default name").click());
    expect(input(mounted.container, "Device name").value).toBe("Unsent draft");
    expect(mounted.container.textContent).toContain("Device changed. Try again.");
    expect(button(mounted.container, "Save name").disabled).toBe(false);
    expect(button(mounted.container, "Restore default name").disabled).toBe(false);
  });

  it("keeps an unknown restore read-only until its shared receipt is reconciled", async () => {
    const client = mobileClient({ resetCurrentDevice: vi.fn(async () => undefined) });
    const state = mobileState();
    const mounted = mount({ client, state });
    act(() => button(mounted.container, "Rename this phone").click());
    act(() => changeInput(input(mounted.container, "Device name"), "Unsent draft"));
    await act(async () => button(mounted.container, "Restore default name").click());
    expect(input(mounted.container, "Device name").value).toBe("Unsent draft");
    expect(button(mounted.container, "Save name").disabled).toBe(true);
    expect(button(mounted.container, "Restore default name").disabled).toBe(true);
    mounted.rerender({ state: { ...state, pending: [{ operationId: "reset-receipt", connectionId: profile.connectionId,
      kind: "device-rename", targetDeviceId: profile.deviceId, state: "unknown" }] } });
    const restored = create(DeviceSchema, { ...device, displayName: device.defaultDisplayName, manualDisplayName: undefined });
    mounted.rerender({ state: { ...state, owner: create(SnapshotSchema, { ...state.owner!, devices: [restored] }) } });
    expect(input(mounted.container, "Device name").value).toBe("Native phone");
    expect(mounted.container.textContent).toContain("Default device name restored.");
    expect(button(mounted.container, "Save name").disabled).toBe(false);
    expect(client.resetCurrentDevice).toHaveBeenCalledOnce();
    expect(client.renameCurrentDevice).not.toHaveBeenCalled();
  });

  it("requires one exact active profile, connection, and current mobile device", () => {
    expect(resolveMobileSettingsCurrentDevice(mobileState())?.device.deviceId).toBe(profile.deviceId);
    expect(resolveMobileSettingsCurrentDevice(mobileState({ saved: [profile, profile] }))).toBeUndefined();
    expect(resolveMobileSettingsCurrentDevice(mobileState({ owner: create(SnapshotSchema, {
      server: { serverId: profile.serverId, apiVersion: "joko.v1" },
      connections: [connection],
      devices: [create(DeviceSchema, { ...device, kind: DeviceKind.DESKTOP })]
    }) }))).toBeUndefined();
    expect(resolveMobileSettingsCurrentDevice(mobileState({ node: {
      ...mobileState().node!, serverId: "different-node"
    } }))).toBeUndefined();

    const withoutRevision = mobileState({ owner: create(SnapshotSchema, {
      server: { serverId: profile.serverId, apiVersion: "joko.v1" },
      connections: [connection],
      devices: [create(DeviceSchema, { ...device, version: undefined })]
    }) });
    const mounted = mount({ state: withoutRevision });
    expect(button(mounted.container, "Rename this phone").disabled).toBe(true);
  });

  it("adjusts wallpaper visibility (0-100%) and blur (0-20) via continuous adjustable sliders with circular thumbs and resets", async () => {
    const file = { id: "wp-1", video: "mp4" as const, width: 1080, height: 1920, imageUri: "file:///poster.jpg", videoUri: "file:///loop.mp4" };
    const storage = { getItem: vi.fn(async () => null), setItem: vi.fn(async () => {}), removeItem: vi.fn(async () => {}) };
    const files = {
      prepareCustomWallpaper: vi.fn(async () => file),
      discardCustomWallpaper: vi.fn(async () => {}),
      restoreCustomWallpaper: vi.fn(async () => file),
      cleanUnusedCustomWallpapers: vi.fn(async () => {}),
    };
    const wallpaper = new MobileWallpaperStore(storage, true, async () => files);
    await wallpaper.importAsset({ uri: "file:///src.mp4", type: "video", width: 1080, height: 1920 } as never);

    const { container } = mount({ wallpaper });

    // Discrete step buttons (-10% / +10% / -2 / +2) are gone; continuous adjustable sliders are present
    expect(container.querySelector('button[aria-label="Visibility -10%"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Blur +2"]')).toBeNull();

    type SliderEl = HTMLElement & {
      __rnResponderTerminate?: () => void;
      __rnAccessibilityAction?: (e: { nativeEvent: { actionName: string } }) => void;
      __rnLayout?: (e: { nativeEvent: { layout: { width: number; height: number } } }) => void;
      __rnResponderGrant?: (e: { nativeEvent: { locationX: number; pageX?: number } }) => void;
      __rnResponderMove?: (e: { nativeEvent: { locationX: number; pageX?: number } }) => void;
      __rnResponderRelease?: (e: { nativeEvent: { locationX: number; pageX?: number } }) => void;
    };

    const visSlider = container.querySelector<SliderEl>('[data-testid="settings.wallpaper.visibility"]')!;
    const blurSlider = container.querySelector<SliderEl>('[data-testid="settings.wallpaper.blur"]')!;
    const visThumb = container.querySelector<HTMLElement>('[data-testid="settings.wallpaper.visibility.thumb"]')!;

    expect(visSlider.getAttribute("role")).toBe("adjustable");
    expect(visSlider.getAttribute("aria-valuemin")).toBe("0");
    expect(visSlider.getAttribute("aria-valuemax")).toBe("100");
    expect(visSlider.getAttribute("aria-valuenow")).toBe("22");
    expect(visThumb.getAttribute("data-native-radius")).toBe("10");

    // Measure 220px width -> 200px track span (220 - 20 thumb); drag to x = 10 + 130 = 140 -> 65%
    act(() => visSlider.__rnLayout?.({ nativeEvent: { layout: { width: 220, height: 44 } } }));
    act(() => visSlider.__rnResponderGrant?.({ nativeEvent: { locationX: 100, pageX: 100 } }));
    act(() => visSlider.__rnResponderMove?.({ nativeEvent: { locationX: 140, pageX: 140 } }));
    expect(visSlider.getAttribute("aria-valuenow")).toBe("65");
    await act(async () => visSlider.__rnResponderRelease?.({ nativeEvent: { locationX: 140, pageX: 140 } }));
    expect(wallpaper.snapshot.appearance.visibility).toBe(65);
    act(() => visSlider.__rnResponderGrant?.({ nativeEvent: { locationX: 25, pageX: 25 } }));
    act(() => visSlider.__rnResponderTerminate?.());
    await act(async () => visSlider.__rnResponderRelease?.({ nativeEvent: { locationX: 10, pageX: 10 } }));
    expect(visSlider.getAttribute("aria-valuenow")).toBe("65");
    expect(wallpaper.snapshot.appearance.visibility).toBe(65);

    // Accessibility increment / decrement on blur slider (0..20)
    expect(blurSlider.getAttribute("role")).toBe("adjustable");
    expect(blurSlider.getAttribute("aria-valuemax")).toBe("20");
    await act(async () => blurSlider.__rnAccessibilityAction?.({ nativeEvent: { actionName: "increment" } }));
    expect(wallpaper.snapshot.appearance.blur).toBe(1);

    // Reset restores default appearance
    const resetBtn = button(container, "Reset wallpaper visibility and blur");
    expect(resetBtn.disabled).toBe(false);
    await act(async () => resetBtn.click());
    expect(wallpaper.snapshot.appearance).toEqual({ visibility: null, blur: 0 });
  });

  it("keeps the external import sheet open across same-owner refresh when a batch completes and closes on owner change", async () => {
    const runningJob = create(ExternalSessionImportJobSchema, {
      requestId: "req-refresh-keep",
      status: "running",
      items: [
        create(ExternalSessionImportItemSchema, { key: "pi:a", source: "pi", title: "Pi task", status: "running", step: "messages" }),
        create(ExternalSessionImportItemSchema, { key: "codex:b", source: "codex", title: "Codex task", status: "ready", mode: "handoff", harness: "pi", harnessLabel: "Pi", sessionId: "sess-codex" })
      ]
    });
    const doneJob = create(ExternalSessionImportJobSchema, {
      requestId: "req-refresh-keep",
      status: "done",
      items: [
        create(ExternalSessionImportItemSchema, { key: "pi:a", source: "pi", title: "Pi task", status: "ready", mode: "native", harness: "pi", harnessLabel: "Pi", sessionId: "sess-pi" }),
        create(ExternalSessionImportItemSchema, { key: "codex:b", source: "codex", title: "Codex task", status: "ready", mode: "handoff", harness: "pi", harnessLabel: "Pi", sessionId: "sess-codex" })
      ]
    });
    let resolveWatch!: (job: typeof doneJob) => void;
    const watchDone = new Promise<typeof doneJob>((resolve) => { resolveWatch = resolve; });
    const scanResponse = create(ScanExternalSessionsResponseSchema, { candidates: [] });
    let importScope = new AbortController();
    const restoredJob = vi.fn(async (id?: string) => id === doneJob.requestId ? doneJob : undefined);
    const openResult = vi.fn(async () => {
      importScope.abort();
      importScope = new AbortController();
      return importScope.signal;
    });
    const makeApi = (ownerKey: string) => ({
      ownerKey,
      scanScope: importScope.signal,
      deviceName: "Field Mac",
      openResult,
      client: {
        scan: vi.fn(async () => scanResponse),
        start: vi.fn(async () => runningJob),
        getJob: (id?: string) => refreshed ? restoredJob(id) : Promise.resolve(runningJob),
        cancel: vi.fn(async () => ({ cancelled: false, job: runningJob })),
        relocate: vi.fn(async () => ({ sessionId: "sess-pi", targetId: "t", workingDir: "/tmp" })),
        async *watch() {
          yield runningJob;
          yield await watchDone;
        }
      }
    });
    let currentOwnerKey = "stable-owner-key-1";
    let refreshed = false;
    const refresh = vi.fn(async () => undefined);
    const onOpenSession = vi.fn();
    const client = mobileClient({
      refresh,
      externalSessionImportApi: () => makeApi(currentOwnerKey)
    });
    const mounted = mount({ client, onOpenSession });

    await act(async () => {
      button(mounted.container, "Import from other AI tools").click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mounted.container.textContent).toContain("Importing 2 tasks");

    // Batch completes -> triggers onRefresh(), which transiently moves state.status to "connecting" then back to "connected"
    await act(async () => {
      resolveWatch(doneJob);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(mounted.container.textContent).toContain("Imported 2 tasks");

    // Simulate client.refresh() transient "connecting" -> "connected" cycle on the SAME paired computer
    mounted.rerender({ state: mobileState({ status: "connecting" }) });
    expect(mounted.container.textContent).toContain("Imported 2 tasks");
    expect(mounted.container.querySelector<HTMLButtonElement>('[data-testid="mobile-session-import-result-codex:b"]')?.disabled).toBe(true);
    await act(async () => { importScope.abort(); });
    expect(mounted.container.textContent).not.toContain("Imported 2 tasks");
    refreshed = true;
    importScope = new AbortController();
    await act(async () => { mounted.rerender({ state: mobileState({ status: "connected" }) }); });
    expect(restoredJob).toHaveBeenCalledExactlyOnceWith(doneJob.requestId);
    expect(refresh).toHaveBeenCalledOnce();
    expect(mounted.container.textContent).toContain("Imported 2 tasks");

    // Result row remains clickable after refresh and opens the imported session
    const resultButton = mounted.container.querySelector<HTMLButtonElement>('[data-testid="mobile-session-import-result-codex:b"]');
    expect(resultButton).not.toBeNull();
    await act(async () => { resultButton!.click(); });
    expect(openResult).toHaveBeenCalledWith(doneJob.requestId, "codex:b", "sess-codex", expect.any(AbortSignal));
    expect(onOpenSession).toHaveBeenCalledWith("sess-codex");

    // Reopen sheet, then verify switching paired computer / ownerKey closes it immediately
    await act(async () => {
      button(mounted.container, "Import from other AI tools").click();
      await Promise.resolve();
    });
    expect(mounted.container.querySelector('[data-testid="mobile-session-import-sheet"]')).not.toBeNull();
    currentOwnerKey = "different-owner-key-2";
    mounted.rerender({ state: mobileState({ status: "connected" }) });
    expect(mounted.container.querySelector('[data-testid="mobile-session-import-sheet"]')).toBeNull();
  });
});
