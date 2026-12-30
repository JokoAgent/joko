// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { create } from "@bufbuild/protobuf";
import {
  BackendDescriptorSchema,
  BackendSettingsSchema,
  CapabilityManifestSchema,
  CapabilitySchema,
  CapabilitySupport,
  OwnerSnapshotScopeSchema,
  PermissionMode,
  SessionSchema,
  SessionState,
  SettingsSnapshotSchema,
  SnapshotSchema,
  SnapshotScopeSchema,
  TargetSchema,
  TargetState,
  WorkspaceDescriptorSchema,
  WorkspaceKind,
  capabilityNames,
  type Snapshot
} from "@joko/contracts";
import { emptyMobileFilesState } from "./workspace-files";
import { emptyMobilePartnerPrivateState } from "./mobile-partner-private";
import type { MobileState } from "./mobile-client";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import {
  emptyMobileAutomationsState,
  type MobileAutomationRun,
  type MobileAutomationSchedule,
  type MobileAutomationsState
} from "./mobile-automation";
import {
  MobileAutomationsScreen,
  type MobileAutomationsClient,
  type MobileAutomationsColors
} from "./MobileAutomationsScreen";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("./MobileKeyboardAvoidingView", () => ({
  useMobileKeyboardState: () => ({ visible: false, height: 0 }),
  MobileKeyboardAvoidingView: ({ children, behavior }: { children?: ReactNode; behavior?: string }) =>
    createElement("div", { "data-keyboard-behavior": behavior }, children)
}));

const native = vi.hoisted(() => ({
  pan: undefined as import("react-native").PanResponderCallbacks | undefined,
  width: 390, platform: "android", version: "36", alert: vi.fn(), back: new Set<() => boolean>() }));

vi.mock("react-native", async () => {
  const React = await import("react");
  const element = (tag: string) => ({ accessibilityLabel, accessibilityRole, accessibilityState, onPress, disabled,
    numberOfLines: _numberOfLines, contentContainerStyle: _contentContainerStyle, ...props }: Record<string, unknown> & {
      children?: React.ReactNode;
      accessibilityLabel?: string;
      accessibilityRole?: string;
      accessibilityState?: { selected?: boolean; disabled?: boolean };
      onPress?: () => void;
      disabled?: boolean;
      numberOfLines?: number;
      contentContainerStyle?: unknown;
    }) => React.createElement(tag, {
      ...props,
      ...(accessibilityLabel ? { "aria-label": accessibilityLabel } : {}),
      ...(accessibilityRole ? { role: accessibilityRole } : {}),
      ...(accessibilityState?.selected === undefined ? {} : { "aria-selected": accessibilityState.selected }),
      ...(accessibilityState?.disabled === undefined ? {} : { "aria-disabled": accessibilityState.disabled }),
      ...(onPress ? { onClick: onPress } : {}),
      ...(disabled ? { disabled: true } : {}),
      style: undefined
    }, props.children);
  return {
    ActivityIndicator: () => React.createElement("span", { "data-loading": true }),
    Alert: { alert: native.alert },
    BackHandler: { addEventListener(event: string, handler: () => boolean) {
      expect(event).toBe("hardwareBackPress");
      native.back.add(handler);
      return { remove() { native.back.delete(handler); } };
    } },
    Platform: { get OS() { return native.platform; }, get Version() { return native.version; } },
    PanResponder: { create: (handlers: import("react-native").PanResponderCallbacks) => {
      native.pan = handlers; return { panHandlers: { "data-automation-dismiss": "true" } };
    } },
    Pressable: element("button"),
    ScrollView: element("article"),
    StyleSheet: { create: <T,>(value: T) => value },
    Text: element("span"),
    TextInput: ({ accessibilityLabel, value, onChangeText, editable = true, multiline, ...props }: {
      accessibilityLabel?: string;
      value?: string;
      onChangeText?: (value: string) => void;
      editable?: boolean;
      multiline?: boolean;
    }) => React.createElement(multiline ? "textarea" : "input", {
      ...props,
      "aria-label": accessibilityLabel,
      value,
      disabled: !editable,
      onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => onChangeText?.(event.target.value),
      style: undefined
    }),
    View: element("div"),
    useWindowDimensions: () => ({ width: native.width, height: 844, scale: 1, fontScale: 1 })
  };
});

const colors: MobileAutomationsColors = {
  background: "#fafafa",
  surface: "#fff",
  ink: "#111",
  muted: "#666",
  border: "#ddd",
  accent: "#f90",
  negative: "#b00",
  brandBackground: "#fff0d0"
};

const completedRun: MobileAutomationRun = {
  triggerId: "trigger-completed",
  runId: "run-completed",
  sessionId: "session-actual",
  state: "completed",
  scheduledFor: 1_000,
  triggeredAt: 2_000,
  finishedAt: 3_000,
  durationMs: 1_000,
  resultText: "Build passed",
  zeroCost: true,
  costAttribution: "zero"
};

const interruptedRun: MobileAutomationRun = {
  triggerId: "trigger-interrupted",
  runId: "run-interrupted",
  state: "interrupted",
  scheduledFor: 4_000,
  triggeredAt: 5_000,
  finishedAt: 6_000,
  durationMs: 1_000,
  readAt: 7_000,
  zeroCost: false,
  costAttribution: "unavailable",
  preRun: {
    status: "passed",
    decision: "run",
    durationMs: 200,
    stdout: "Checks passed",
    stdoutTruncated: false,
    stderrTruncated: false,
    timedOut: false,
    aborted: false
  }
};

const projectSchedule: MobileAutomationSchedule = {
  scheduleId: "schedule-project",
  displayName: "Project check",
  state: "enabled",
  source: "project",
  backendId: "backend",
  targetId: "target",
  sessionMode: "fresh",
  recurrence: "cron",
  recurrenceLabel: "cron 0 9 * * *",
  recurrenceExpression: "0 9 * * *",
  timeZone: "Asia/Shanghai",
  inputText: "Check the project",
  editableInputText: "Check the project",
  executionMode: "agent",
  permissionMode: "ask",
  planMode: false,
  useWorktree: false,
  refreshWorktreeRemote: false,
  extraDirectoryIds: [],
  silentWhenIdle: false,
  notifyDesktop: true,
  overlapPolicy: "queue",
  misfirePolicy: "runOnce",
  projectConfigId: "config",
  projectConfigPath: ".joko/automations/check.json",
  unreadRunCount: 1,
  recentRuns: [completedRun],
  revision: { value: 4n, etag: "schedule-r4" },
  generation: 1n
};

const dialogueSchedule: MobileAutomationSchedule = {
  ...projectSchedule,
  scheduleId: "schedule-dialogue",
  displayName: "Personal reminder",
  state: "disabled",
  source: "dialogue",
  recurrence: "manual",
  recurrenceLabel: "Manual",
  recurrenceExpression: "",
  projectConfigId: undefined,
  projectConfigPath: undefined,
  unreadRunCount: 0,
  revision: { value: 2n, etag: "schedule-r2" }
};

function automations(patch: Partial<MobileAutomationsState> = {}): MobileAutomationsState {
  return {
    open: true,
    status: "ready",
    filter: "all",
    schedules: [projectSchedule, dialogueSchedule],
    selectedScheduleId: projectSchedule.scheduleId,
    detail: projectSchedule,
    history: [completedRun, interruptedRun],
    historyStatus: "ready",
    historyNextPageToken: "next-page",
    historyTotalSize: 3,
    runtime: {
      instanceId: "scheduler",
      inFlight: 1,
      slotsInUse: 1,
      maxConcurrentRuns: 4,
      inFlightBySchedule: { [projectSchedule.scheduleId]: 1 },
      waitingBySchedule: {}
    },
    lastSyncedAt: 9_000,
    ...patch
  };
}

function authoringOwner(): Snapshot {
  return create(SnapshotSchema, {
    snapshotId: "owner",
    scope: create(SnapshotScopeSchema, { kind: { case: "owner", value: create(OwnerSnapshotScopeSchema) } }),
    generation: 1n,
    revision: { value: 1n },
    backends: [create(BackendDescriptorSchema, {
      backendId: "backend",
      displayName: "Backend",
      capabilities: create(CapabilityManifestSchema, {
        schemaVersion: "1",
        revision: { value: 1n },
        capabilities: [
          create(CapabilitySchema, { name: capabilityNames.inputText, support: CapabilitySupport.SUPPORTED }),
          create(CapabilitySchema, {
            name: capabilityNames.permissionModes,
            support: CapabilitySupport.SUPPORTED,
            options: { kind: { case: "permission", value: {
              modes: [PermissionMode.ASK, PermissionMode.AUTO], mutableDuringSession: true
            } } }
          }),
          create(CapabilitySchema, { name: capabilityNames.planMode, support: CapabilitySupport.SUPPORTED })
        ]
      })
    })],
    targets: [create(TargetSchema, {
      targetId: "target", backendId: "backend", workspaceId: "workspace", displayName: "Project",
      location: { kind: { case: "serviceNode", value: {} } },
      state: TargetState.ACTIVE, version: { revision: { value: 2n } }
    })],
    workspaces: [create(WorkspaceDescriptorSchema, {
      workspaceId: "workspace", targetId: "target", displayName: "Project", kind: WorkspaceKind.USER_PROJECT,
      serverPathDisplay: "D:\\project", trusted: true, version: { revision: { value: 2n } }
    })],
    sessions: [create(SessionSchema, {
      sessionId: "session-actual", backendId: "backend", targetId: "target", displayName: "Existing task",
      state: SessionState.IDLE, version: { revision: { value: 3n } }
    })],
    settings: create(SettingsSnapshotSchema, {
      revision: { value: 1n },
      backends: [create(BackendSettingsSchema, {
        backendId: "backend", enabled: true, defaultPermissionMode: PermissionMode.ASK
      })]
    })
  });
}

function mobileState(automationPatch: Partial<MobileAutomationsState> = {}, statePatch: Partial<MobileState> = {}): MobileState {
  return {
    status: "connected",
    busy: false,
    saved: [],
    connectionMode: "nearby",
    discoveryState: "idle",
    nearby: [],
    owner: create(SnapshotSchema, {
      sessions: [create(SessionSchema, { sessionId: "session-actual" })]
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
    automations: automations(automationPatch),
    partnerPrivate: emptyMobilePartnerPrivateState(),
    ...statePatch
  };
}

function mobileClient(): MobileAutomationsClient {
  return {
    switchAutomationComputer: vi.fn(async () => undefined),
    openingAutomationSchedules: vi.fn(() => []),
    openAutomations: vi.fn(async () => undefined),
    closeAutomations: vi.fn(() => undefined),
    setAutomationFilter: vi.fn(() => undefined),
    selectAutomation: vi.fn(async () => undefined),
    refreshAutomations: vi.fn(async () => undefined),
    loadMoreAutomationHistory: vi.fn(async () => undefined),
    runAutomation: vi.fn(async () => true),
    setAutomationEnabled: vi.fn(async () => true),
    restartAutomationRun: vi.fn(async () => true),
    markAutomationRunRead: vi.fn(async () => true),
    markAutomationRunsRead: vi.fn(async () => true),
    markAllAutomationRunsRead: vi.fn(async () => true),
    deleteAutomationRun: vi.fn(async () => true),
    openAutomationRunTask: vi.fn(async () => true),
    loadAutomationWorktree: vi.fn(async (targetId) => ({
      targetId, eligibility: "eligible" as const, canRefreshRemote: true, sources: []
    })),
    saveAutomation: vi.fn(async () => projectSchedule),
    prepareAutomationDeletion: vi.fn(async (scheduleId) => ({
      scheduleId, scheduleRevision: "revision", generatedSessionIds: ["session-generated"], inflightCount: 1
    })),
    deleteAutomation: vi.fn(async (scheduleId, disposition) => ({
      scheduleId, disposition, generatedSessionIds: ["session-generated"], completedSessionIds: ["session-generated"],
      failures: [], inflightCount: 1
    })),
    promoteAutomation: vi.fn(async () => projectSchedule),
    cloneProjectAutomation: vi.fn(async () => dialogueSchedule),
    removeProjectAutomation: vi.fn(async () => true),
    reviewProjectAutomations: vi.fn(async () => ({
      serverId: "node", connectionId: "connection", targetId: "target", configHash: "file", reviewToken: "token",
      state: "pending" as const, entries: [{ id: "job", name: "Check", change: "added" as const, details: "node check.mjs" }],
      removedNames: ["Retired"], activeNames: ["Retired"], hasApproval: true
    })),
    reconcileProjectAutomations: vi.fn(async () => true)
  };
}

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  native.width = 390;
  native.platform = "android";
  native.version = "36";
  native.pan = undefined;
  native.alert.mockReset();
});

function mount(
  state: MobileState,
  client = mobileClient(),
  onOpenTask = vi.fn(),
  locale: MobileSupportedLocale = "en"
) {
  const container = document.createElement("div");
  const onBack = vi.fn();
  const render = (next: MobileState, nextLocale: MobileSupportedLocale) => createElement(MobileAutomationsScreen, {
    colors,
    state: next,
    locale: nextLocale,
    client,
    onBack,
    onOpenTask
  });
  root = createRoot(container);
  act(() => root!.render(render(state, locale)));
  return {
    container,
    client,
    onOpenTask,
    rerender: (next: MobileState, nextLocale: MobileSupportedLocale = locale) =>
      act(() => root!.render(render(next, nextLocale)))
  };
}

function button(container: HTMLElement, label: string): HTMLButtonElement {
  const match = container.querySelector(`button[aria-label="${label}"]`);
  if (!(match instanceof HTMLButtonElement)) throw new Error(`Missing button ${label}`);
  return match;
}

function input(container: HTMLElement, label: string): HTMLInputElement | HTMLTextAreaElement {
  const match = container.querySelector(`[aria-label="${label}"]`);
  if (!(match instanceof HTMLInputElement) && !(match instanceof HTMLTextAreaElement)) {
    throw new Error(`Missing input ${label}`);
  }
  return match;
}

function changeInput(element: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("MobileAutomationsScreen", () => {
  it.each([
    ["https://git.team.example/group/project/-/merge_requests/7", "any", "Next scheduled check"],
    ["https://github.com/team/project/pull/7", "any", "Next run"],
    ["https://github.com/team/project/pull/7", "checks", "Next scheduled check"]
  ] as const)("labels the next timed hook for %s (%s) as %s", (url, change, expected) => {
    native.width = 900;
    const detail: MobileAutomationSchedule = { ...dialogueSchedule, state: "enabled", sessionMode: "bound",
      sessionId: "session-actual", recurrence: "cron", recurrenceExpression: "0 9 * * *", nextTriggerAt: Date.now() + 60_000,
      followPullRequest: { url, change }, preRunHook: { command: "node check.mjs", filePath: "" } };
    const { container } = mount(mobileState({ detail, selectedScheduleId: detail.scheduleId, schedules: [detail] }));
    expect(container.textContent).toContain(expected);
    expect(container.textContent).not.toContain(expected === "Next run" ? "Next scheduled check" : "Next run");
  });

  it("shows a read-only list before the opening effect publishes and until the first live catalog", () => {
    const client = mobileClient();
    vi.mocked(client.openingAutomationSchedules).mockReturnValue([projectSchedule]);
    const closed = mobileState({}, { automations: emptyMobileAutomationsState() });
    const { container, rerender } = mount(closed, client);
    expect(client.openingAutomationSchedules).toHaveBeenCalledWith(closed);
    expect(client.openAutomations).toHaveBeenCalledTimes(1);
    const row = button(container, "Open Automation Project check");
    expect(row.disabled).toBe(true);
    act(() => row.click());
    expect(client.selectAutomation).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("Run history");

    rerender(mobileState({}, { automations: emptyMobileAutomationsState(true, "loading") }));
    expect(button(container, "Open Automation Project check").disabled).toBe(true);
    rerender(mobileState());
    expect(button(container, "Open Automation Project check").disabled).toBe(false);
    expect(button(container, "Open Automation Personal reminder").disabled).toBe(false);

    const empty = { ...emptyMobileAutomationsState(true, "ready"), lastSyncedAt: 1 };
    rerender(mobileState({}, { automations: empty }));
    expect(container.textContent).not.toContain("Project check");
    rerender(mobileState({}, { automations: { ...empty, status: "loading" } }));
    expect(container.textContent).not.toContain("Project check");
  });

  it("searches the registered project directory even while a task has an isolated checkout", () => {
    const owner = authoringOwner();
    owner.workspaces.push(create(WorkspaceDescriptorSchema, { ...owner.workspaces[0]!, workspaceId: "isolated",
      serverPathDisplay: "D:\\checkouts\\task" }));
    const { container } = mount(mobileState({}, { owner }), mobileClient());
    const search = input(container, "Search Automations");
    act(() => changeInput(search, "D:\\project"));
    expect(button(container, "Open Automation Project check").disabled).toBe(false);
    act(() => changeInput(search, "checkouts"));
    expect(container.textContent).toContain("No matching Automations");
  });

  it("searches the original read-only Automations list and replaces it with the live catalog", () => {
    native.platform = "ios";
    native.version = "26.2";
    const client = mobileClient();
    const cached = { ...projectSchedule, inputText: "Inspect the staged workspace report" };
    vi.mocked(client.openingAutomationSchedules).mockReturnValue([cached, dialogueSchedule]);
    const initial = mobileState({}, { automations: emptyMobileAutomationsState() });
    const { container, rerender } = mount(initial, client);
    const search = input(container, "Search Automations");
    const cachedRow = button(container, "Open Automation Project check");
    expect(cachedRow.compareDocumentPosition(search) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    act(() => changeInput(search, " STAGED WORKSPACE "));
    expect(button(container, "Open Automation Project check").disabled).toBe(true);
    expect(container.querySelector('[aria-label="Open Automation Personal reminder"]')).toBeNull();
    expect(client.selectAutomation).not.toHaveBeenCalled();
    rerender(mobileState());
    expect(container.textContent).toContain("No matching Automations");
    expect(input(container, "Search Automations").value).toBe(" STAGED WORKSPACE ");
    rerender(mobileState({}, { activeProfileId: "another-home" }));
    expect(input(container, "Search Automations").value).toBe("");
    expect(button(container, "Open Automation Project check").disabled).toBe(false);
    expect(button(container, "Open Automation Personal reminder").disabled).toBe(false);
  });

  it("retires the original Automation editor and native confirmation when the same profile is paired again", async () => {
    native.width = 900;
    const client = mobileClient();
    const paired = (connectionId: string) => mobileState({}, {
      activeProfileId: "home", owner: authoringOwner(), saved: [{
        profileId: "home", serverId: "node", deviceId: "phone", connectionId, origin: "https://example.test",
        displayName: "Home", automatic: true, credentialState: "available", pendingOperations: []
      }]
    });
    const { container, rerender } = mount(paired("original"), client);
    act(() => button(container, "Pause").click());
    const pause = native.alert.mock.calls.at(-1)![2][1].onPress;
    act(() => button(container, "Edit").click());
    act(() => changeInput(input(container, "Automation name"), "Original private draft"));
    rerender(paired("replacement"));
    expect(container.querySelector('[aria-label="Automation name"]')).toBeNull();
    act(() => button(container, "Edit").click());
    expect(input(container, "Automation name").value).toBe(projectSchedule.displayName);
    await act(async () => pause());
    expect(client.setAutomationEnabled).not.toHaveBeenCalled();
    expect(client.saveAutomation).not.toHaveBeenCalled();
  });

  it("retires the original Automation confirmation on selection or revision changes and ignores late navigation", async () => {
    native.width = 900;
    const client = mobileClient();
    const { container, rerender, onOpenTask } = mount(mobileState(), client);
    for (const change of [
      { selectedScheduleId: dialogueSchedule.scheduleId, detail: dialogueSchedule },
      { schedules: [{ ...projectSchedule, revision: { value: 5n, etag: "schedule-r5" } }] }
    ]) {
      act(() => button(container, "Pause").click());
      const stale = native.alert.mock.calls.at(-1)![2][1].onPress;
      rerender(mobileState(change));
      if ("schedules" in change) expect(button(container, "Edit").disabled).toBe(true);
      rerender(mobileState());
      await act(async () => stale());
    }
    expect(client.setAutomationEnabled).not.toHaveBeenCalled();
    let reject!: (error: Error) => void;
    vi.mocked(client.runAutomation).mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    act(() => button(container, "Run now").click());
    rerender(mobileState({ selectedScheduleId: dialogueSchedule.scheduleId, detail: dialogueSchedule }));
    await act(async () => reject(new Error("Failure for the original schedule")));
    expect(container.textContent).not.toContain("Failure for the original schedule");
    rerender(mobileState());
    let finish!: (opened: boolean) => void;
    vi.mocked(client.openAutomationRunTask).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    act(() => button(container, "Open task").click());
    rerender(mobileState({}, { activeProfileId: "different-home" }));
    await act(async () => finish(true));
    vi.mocked(client.openAutomationRunTask).mockResolvedValueOnce(false);
    await act(async () => button(container, "Open task").click());
    expect(client.openAutomationRunTask).toHaveBeenCalledTimes(2);
    expect(onOpenTask).not.toHaveBeenCalled();
  });

  it("keeps the original unsent catalog receipt visible and the repeated failure unread", async () => {
    native.width = 900;
    const client = mobileClient();
    const first: MobileAutomationRun = { ...interruptedRun, state: "failed", error: "First catalog lookup failed",
      preRun: { ...interruptedRun.preRun!, checkSucceeded: true, recheckPending: true, transientQuiet: true } };
    const repeated: MobileAutomationRun = { ...interruptedRun, triggerId: "next-check", runId: "later-run", state: "failed",
      scheduledFor: 8_000, triggeredAt: 9_000, finishedAt: 10_000, error: "Repeated catalog lookup failed", readAt: undefined,
      preRun: { ...interruptedRun.preRun!, checkSucceeded: true } };
    const { container, rerender } = mount(mobileState({ history: [repeated, first] }), client);
    expect(container.textContent).toContain(first.error);
    expect(container.textContent).toContain(repeated.error);
    expect(container.textContent?.match(/No request was sent\. The next scheduled check will revisit this work\./gu)).toHaveLength(1);
    rerender(mobileState({ history: [repeated] }));
    expect(container.textContent).not.toContain("No request was sent.");
    expect(container.textContent).toContain(repeated.error);
    expect(client.markAutomationRunRead).not.toHaveBeenCalled();
    await act(async () => button(container, "Mark read").click());
    expect(client.markAutomationRunRead).toHaveBeenCalledExactlyOnceWith(projectSchedule.scheduleId, repeated.triggerId);
  });

  it("shows the captured script, code and streak for the failed precheck in history", () => {
    native.width = 900;
    const failed: MobileAutomationRun = { ...interruptedRun, state: "failed", preRun: { ...interruptedRun.preRun!,
      status: "failed", decision: "block", precheckScript: "watch.mjs", precheckCode: "HTTP 403", precheckFailures: 2 } };
    const { container } = mount(mobileState({ history: [failed] }));
    expect(container.textContent).toContain("watch.mjs · HTTP 403 · 2 consecutive failures");
  });

  it("renders grouped filters and uses a narrow list-to-detail selection", async () => {
    native.width = 390;
    const client = mobileClient();
    const { container } = mount(mobileState(), client);

    expect(container.textContent).toContain("Project");
    expect(container.textContent).toContain("Dialogue");
    expect(container.textContent).not.toContain("Run history");
    act(() => button(container, "Paused Automations").click());
    expect(client.setAutomationFilter).toHaveBeenCalledWith("paused");
    await act(async () => button(container, "Open Automation Project check").click());

    expect(client.selectAutomation).toHaveBeenCalledWith(projectSchedule.scheduleId);
    expect(container.textContent).toContain("Run history (2/3)");
    expect(container.textContent).toContain("Build passed");
  });

  it("renders wide list/detail, confirms in-flight pause impact, and exposes eligible run controls", async () => {
    native.width = 900;
    const client = mobileClient();
    const onOpenTask = vi.fn();
    const { container } = mount(mobileState(), client, onOpenTask);

    expect(container.textContent).toContain("Project check");
    expect(container.textContent).toContain("Run history (2/3)");
    act(() => button(container, "Pause").click());
    expect(native.alert).toHaveBeenCalledWith(
      "Pause Project check?",
      expect.stringContaining("1 run is currently in flight"),
      expect.any(Array)
    );
    const pauseAction = native.alert.mock.calls[0]?.[2]?.[1] as { onPress?: () => void } | undefined;
    await act(async () => pauseAction?.onPress?.());
    expect(client.setAutomationEnabled).toHaveBeenCalledWith(projectSchedule.scheduleId, false);

    await act(async () => button(container, "Mark read").click());
    expect(client.markAutomationRunRead).toHaveBeenCalledWith(projectSchedule.scheduleId, completedRun.triggerId);
    await act(async () => button(container, "Restart").click());
    expect(client.restartAutomationRun).toHaveBeenCalledWith(projectSchedule.scheduleId, interruptedRun.triggerId);
    await act(async () => button(container, "Open task").click());
    expect(client.openAutomationRunTask).toHaveBeenCalledWith(projectSchedule.scheduleId, completedRun.triggerId);
    expect(onOpenTask).toHaveBeenCalledTimes(1);
  });

  it.each([390, 900])("shows the Run now rejection in the original detail at %i dp after a healthy refresh", async (width) => {
    native.width = width;
    const client = mobileClient();
    const error = "Schedule has expired and cannot be triggered.";
    vi.mocked(client.runAutomation).mockRejectedValueOnce(new Error(error));
    const { container, rerender } = mount(mobileState(), client);
    if (width < 700) await act(async () => button(container, "Open Automation Project check").click());
    await act(async () => button(container, "Run now").click());
    expect(client.runAutomation).toHaveBeenCalledExactlyOnceWith(projectSchedule.scheduleId);
    rerender(mobileState({ status: "ready", error: undefined }));
    expect(container.textContent).toContain(error);
    expect(container.textContent).toContain("Run history (2/3)");
  });

  it("shows loading, empty and error states without granting controls", () => {
    const loading = mount(mobileState({ status: "loading", schedules: [], selectedScheduleId: undefined,
      detail: undefined, history: [], historyStatus: "loading", historyTotalSize: 0 })).container;
    expect(loading.textContent).toContain("Loading Automations…");
    act(() => root?.unmount());
    root = undefined;

    const empty = mount(mobileState({ schedules: [], selectedScheduleId: undefined, detail: undefined,
      history: [], historyTotalSize: 0 })).container;
    expect(empty.textContent).toContain("No Automations");
    act(() => root?.unmount());
    root = undefined;

    const failed = mount(mobileState({ status: "error", error: "Schedule catalog failed" })).container;
    expect(failed.querySelector('[role="alert"]')?.textContent).toContain("Schedule catalog failed");
  });

  it("keeps saved offline summaries visible while details, history and mutations stay disabled", async () => {
    native.width = 900;
    const client = mobileClient();
    const state = mobileState({
      status: "offline",
      detail: undefined,
      history: [],
      historyStatus: "idle",
      historyNextPageToken: undefined,
      historyTotalSize: 0,
      runtime: undefined,
      error: "Reconnect to inspect or control Automations."
    }, { status: "offline", offlineSnapshotAt: 1_000 });
    const { container } = mount(state, client);

    expect(container.textContent).toContain("Project check");
    expect(container.textContent).toContain("Run history is not cached");
    expect(button(container, "Run now").disabled).toBe(true);
    expect(button(container, "Pause").disabled).toBe(true);
    expect(container.textContent).toContain("verified saved Schedule summaries");
    await act(async () => button(container, "Run now").click());
    expect(client.runAutomation).not.toHaveBeenCalled();
  });

  it("creates an Automation from the mounted full editor", async () => {
    const client = mobileClient();
    const state = mobileState({
      schedules: [], selectedScheduleId: undefined, detail: undefined, history: [], historyTotalSize: 0
    }, { owner: authoringOwner() });
    const { container } = mount(state, client);

    act(() => button(container, "New").click());
    expect(input(container, "Scheduled input").closest('[data-keyboard-behavior="height"]')).not.toBeNull();
    act(() => {
      changeInput(input(container, "Automation name"), "Mobile release check");
      changeInput(input(container, "Scheduled input"), "Check the release notes");
    });
    await act(async () => button(container, "Create Automation").click());

    expect(client.saveAutomation).toHaveBeenCalledWith(expect.objectContaining({
      name: "Mobile release check",
      targetId: "target",
      inputText: "Check the release notes",
      permissionMode: "ask"
    }), undefined);
  });

  it("clears incompatible Worktree state when the mounted editor leaves fresh-task mode", async () => {
    const client = mobileClient();
    const state = mobileState({
      schedules: [], selectedScheduleId: undefined, detail: undefined, history: [], historyTotalSize: 0
    }, { owner: authoringOwner() });
    const { container } = mount(state, client);

    act(() => button(container, "New").click());
    act(() => {
      changeInput(input(container, "Automation name"), "Persistent check");
      changeInput(input(container, "Scheduled input"), "Run the check");
      button(container, "Isolated Worktree").click();
    });
    await act(async () => undefined);
    expect(client.loadAutomationWorktree).toHaveBeenCalledWith("target");
    act(() => button(container, "Persistent task").click());
    await act(async () => button(container, "Create Automation").click());

    expect(client.saveAutomation).toHaveBeenCalledWith(expect.objectContaining({
      sessionMode: "persistent",
      useWorktree: false,
      worktreeSourceRef: undefined,
      refreshWorktreeRemote: false
    }), undefined);
  });

  it("routes Android Back through the original dirty editor and ignores repeated or stale discard requests", async () => {
    native.width = 900;
    const client = mobileClient();
    const connected = mobileState({}, { owner: authoringOwner() });
    const mounted = mount(connected, client);
    const back = () => {
      expect(native.back.size).toBe(1);
      expect([...native.back][0]!()).toBe(true);
    };
    expect(native.back.size).toBe(0);
    act(() => button(mounted.container, "Edit").click());
    act(back);
    expect(native.alert).not.toHaveBeenCalled();
    expect(native.back.size).toBe(0);
    act(() => button(mounted.container, "Edit").click());
    act(() => changeInput(input(mounted.container, "Automation name"), "Unsent name"));
    mounted.rerender(mobileState({ status: "offline" }, { status: "offline", owner: authoringOwner(), offlineSnapshotAt: 1_000 }));
    act(() => { back(); back(); });
    expect(native.alert).toHaveBeenCalledTimes(1);
    const choices = native.alert.mock.calls[0]![2] as { style: string; onPress(): void }[];
    expect(choices.map(choice => choice.style)).toEqual(["cancel", "destructive"]);
    act(() => choices[0]!.onPress());
    expect(input(mounted.container, "Automation name").value).toBe("Unsent name");
    act(back);
    const discard = native.alert.mock.calls[1]![2][1].onPress;
    act(() => discard());
    expect(native.back.size).toBe(0);
    mounted.rerender(connected);
    act(() => button(mounted.container, "Edit").click());
    act(() => discard());
    expect(input(mounted.container, "Automation name").value).toBe(projectSchedule.displayName);
    expect(client.saveAutomation).not.toHaveBeenCalled();
  });

  it("retires the original Automation save on close before a queued press reaches the editor", async () => {
    native.width = 900;
    const { container, client } = mount(mobileState({}, { owner: authoringOwner() }));
    act(() => button(container, "Edit").click());
    const close = [...native.back][0]!;
    const save = button(container, "Save");
    await act(async () => {
      expect(close()).toBe(true);
      save.click();
    });
    expect(client.saveAutomation).not.toHaveBeenCalled();
    act(() => button(container, "New").click());
    act(() => changeInput(input(container, "Automation name"), "Discard me"));
    act(() => button(container, "Close editor").click());
    const create = button(container, "Create Automation");
    await act(async () => {
      native.alert.mock.calls.at(-1)![2][1].onPress();
      create.click();
    });
    expect(client.saveAutomation).not.toHaveBeenCalled();
    act(() => button(container, "New").click());
    act(() => { close(); });
    act(() => changeInput(input(container, "Automation name"), "New draft"));
    await act(async () => button(container, "Save").click());
    expect(client.saveAutomation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "New draft" }), undefined);
  });

  it.each(["ios", "android"])("binds each discard request to one dirty editor confirmation, including the header swipe on %s", platform => {
    native.width = 900;
    native.platform = platform;
    const { container } = mount(mobileState({}, { owner: authoringOwner() }));
    act(() => button(container, "Edit").click());
    const name = () => input(container, "Automation name");
    act(() => changeInput(name(), "Stay here"));
    act(() => button(container, "Close editor").click());
    const first = native.alert.mock.calls[0]![2];
    act(() => first[0].onPress());
    act(() => button(container, "Close editor").click());
    act(() => { first[1].onPress(); first[0].onPress(); });
    expect(name().value).toBe("Stay here");
    act(() => native.alert.mock.calls[1]![2][0].onPress());
    const handle = button(container, "Close editor").closest("[data-automation-dismiss]");
    expect(handle).not.toBeNull();
    // Android ScrollView can take native vertical drags before JS sees release.
    // The title and the editable form must not share that scroll responder.
    expect(name().closest("article")).not.toBeNull();
    expect(handle!.closest("article")).toBeNull();
    expect(name().closest("[data-automation-dismiss]")).toBeNull();
    const drag = (dx: number, dy: number, touches = 1) => {
      const current = native.pan!;
      const event = {} as import("react-native").GestureResponderEvent;
      const gesture = { dx, dy, numberActiveTouches: touches } as import("react-native").PanResponderGestureState;
      if (current.onMoveShouldSetPanResponderCapture!(event, gesture)) {
        current.onPanResponderRelease!(event, { ...gesture, numberActiveTouches: 0 });
      }
    };
    act(() => { drag(60, 10); drag(0, 20); drag(0, 190, 2); });
    expect(native.alert).toHaveBeenCalledTimes(2);
    act(() => { drag(0, 190); drag(0, 190); });
    expect(native.alert).toHaveBeenCalledTimes(3);
    act(() => native.alert.mock.calls[2]![2][0].onPress());
    expect(name().value).toBe("Stay here");
    act(() => drag(0, 190));
    act(() => native.alert.mock.calls[3]![2][1].onPress());
    expect(button(container, "Edit")).toBeTruthy();
  });

  it("keeps a missing Automation project explicit until reselected, includes template edits and resolves a blank time zone", async () => {
    const client = mobileClient(), owner = authoringOwner();
    const state = { schedules: [], selectedScheduleId: undefined, detail: undefined, history: [], historyTotalSize: 0 };
    const { container, rerender } = mount(mobileState(state, { owner }), client);
    act(() => button(container, "New").click());
    const parameter = input(container, "Template parameter");
    act(() => changeInput(parameter, "example"));
    act(() => button(container, "Close editor").click());
    expect(native.alert).toHaveBeenCalledOnce();
    act(() => native.alert.mock.calls[0]![2][0].onPress());
    const replacement = authoringOwner();
    replacement.targets[0]!.targetId = "other";
    replacement.targets[0]!.displayName = "Other project";
    replacement.workspaces[0]!.targetId = "other";
    rerender(mobileState(state, { owner: replacement }));
    expect(parameter.value).toBe("example");
    expect(container.textContent).toContain("Unavailable");
    expect(button(container, "Create Automation").disabled).toBe(true);
    expect(button(container, "Save").disabled).toBe(true);
    act(() => button(container, "Create Automation").click());
    expect(client.saveAutomation).not.toHaveBeenCalled();
    act(() => button(container, "Other project").click());
    expect(button(container, "Create Automation").disabled).toBe(false);
    const zone = input(container, "IANA time zone");
    const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
    act(() => changeInput(zone, "Asia/Kathmandu"));
    act(() => button(container, "IANA time zone · Asia/Kathmandu").click());
    expect(button(container, "Asia/Kathmandu").getAttribute("aria-selected")).toBe("true");
    act(() => button(container, "Europe/Berlin").click());
    expect(zone.value).toBe("Europe/Berlin");
    act(() => changeInput(zone, ""));
    expect(button(container, "IANA time zone · " + local)).toBeTruthy();
    await act(async () => button(container, "Create Automation").click());
    expect(client.saveAutomation).toHaveBeenCalledWith(expect.objectContaining({ targetId: "other", timeZone: local }), undefined);
  });

  it("moves only a new local Automation draft to the explicitly selected paired computer and never auto-saves it", async () => {
    const client = mobileClient();
    const profile = (name: string) => ({
      profileId: name, serverId: name, deviceId: "phone", connectionId: name, origin: "https://" + name + ".test",
      displayName: "Computer", automatic: false, credentialState: "available" as const, pendingOperations: []
    });
    const paired = (name: string, connectionId = "work") => {
      const owner = authoringOwner();
      owner.targets[0]!.targetId = name;
      owner.workspaces[0]!.targetId = name;
      return mobileState({}, { activeProfileId: name, owner, saved: [profile("home"), { ...profile("work"), connectionId }] });
    };
    const { container, rerender } = mount(paired("home"), client);
    const work = "Computer · https://work.test";
    act(() => button(container, "New").click());
    act(() => { changeInput(input(container, "Automation name"), "Local review"); changeInput(input(container, "Scheduled input"), "Review docs"); });
    vi.mocked(client.switchAutomationComputer).mockRejectedValueOnce(new Error("Computer unavailable"));
    await act(async () => button(container, work).click());
    expect(input(container, "Automation name").value).toBe("Local review");
    expect(container.textContent).toContain("Computer unavailable");
    vi.mocked(client.switchAutomationComputer).mockImplementationOnce(async (_from, _to, _signal, adopt) => { adopt(); });
    await act(async () => button(container, work).click());
    rerender(paired("work"));
    expect(button(container, work).getAttribute("aria-selected")).toBe("true");
    expect(input(container, "Scheduled input").value).toBe("Review docs");
    expect(client.saveAutomation).not.toHaveBeenCalled();
    act(() => button(container, "Close editor").click());
    expect(native.alert).toHaveBeenCalledOnce();
    act(() => native.alert.mock.calls[0]![2][0].onPress());
    await act(async () => button(container, "Create Automation").click());
    expect(client.saveAutomation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      name: "Local review", inputText: "Review docs", targetId: "work", sessionMode: "fresh", permissionMode: "ask"
    }), undefined);
    act(() => button(container, "New").click());
    expect(input(container, "Scheduled input").value).toBe("");
    rerender(paired("home"));
    act(() => button(container, "New").click());
    act(() => changeInput(input(container, "Scheduled input"), "Private"));
    vi.mocked(client.switchAutomationComputer).mockImplementationOnce(async (_from, _to, _signal, adopt) => { adopt(); });
    await act(async () => button(container, work).click());
    rerender(paired("work", "replacement"));
    expect(container.querySelector('[aria-label="Automation name"]')).toBeNull();
  });

  it("treats a computer-only Automation change as dirty and cancels an outstanding choice on Back", async () => {
    const client = mobileClient(), owner = authoringOwner();
    const profiles = ["home", "work"].map(name => ({
      profileId: name, serverId: name, deviceId: "phone", connectionId: name, origin: "https://" + name + ".test",
      displayName: name, automatic: false, credentialState: "available" as const, pendingOperations: []
    }));
    const paired = (activeProfileId: string) => mobileState({}, { owner, activeProfileId, saved: profiles });
    const { container, rerender } = mount(paired("home"), client);
    act(() => button(container, "New").click());
    let finish!: () => void;
    vi.mocked(client.switchAutomationComputer).mockImplementationOnce((_from, _to, signal, adopt) =>
      new Promise(resolve => { finish = () => { if (!signal.aborted) adopt(); resolve(); }; }));
    act(() => { button(container, "work").click(); button(container, "work").click(); });
    expect(client.switchAutomationComputer).toHaveBeenCalledOnce();
    expect(button(container, "Create Automation").disabled).toBe(true);
    act(() => { [...native.back][0]!(); });
    expect(vi.mocked(client.switchAutomationComputer).mock.calls[0]![2].aborted).toBe(true);
    await act(async () => finish());
    vi.mocked(client.switchAutomationComputer).mockImplementationOnce(async (_from, _to, _signal, adopt) => { adopt(); });
    await act(async () => button(container, "work").click());
    rerender(paired("work"));
    act(() => button(container, "Close editor").click());
    expect(native.alert).toHaveBeenCalledOnce();
    expect(client.saveAutomation).not.toHaveBeenCalled();
  });

  it("consumes Android Back while saving and keeps the editor after an uncertain result", async () => {
    native.width = 900;
    const client = mobileClient();
    let settle!: () => void;
    vi.mocked(client.saveAutomation).mockImplementationOnce(() => new Promise(resolve => { settle = () => resolve(undefined); }));
    const mounted = mount(mobileState({}, { owner: authoringOwner() }), client);
    act(() => button(mounted.container, "Edit").click());
    act(() => changeInput(input(mounted.container, "Automation name"), "Keep during save"));
    act(() => button(mounted.container, "Save Automation").click());
    act(() => { expect([...native.back][0]!()).toBe(true); });
    expect(native.alert).not.toHaveBeenCalled();
    await act(async () => { settle(); });
    expect(input(mounted.container, "Automation name").value).toBe("Keep during save");
    act(() => { expect([...native.back][0]!()).toBe(true); });
    expect(native.alert).toHaveBeenCalledTimes(1);
  });

  it("retains a dirty edit read-only across offline rerender and confirms close", async () => {
    native.width = 900;
    const client = mobileClient();
    const connected = mobileState({}, { owner: authoringOwner() });
    const mounted = mount(connected, client);

    act(() => button(mounted.container, "Edit").click());
    act(() => changeInput(input(mounted.container, "Automation name"), "Edited project check"));
    act(() => button(mounted.container, "Close editor").click());
    expect(native.alert).toHaveBeenCalledWith(
      "Discard Automation draft?",
      expect.stringContaining("unsaved changes"),
      expect.any(Array)
    );

    mounted.rerender(mobileState({ status: "offline" }, {
      status: "offline", owner: authoringOwner(), offlineSnapshotAt: 1_000
    }));
    expect(input(mounted.container, "Automation name").value).toBe("Edited project check");
    expect(input(mounted.container, "Automation name").disabled).toBe(true);
    mounted.rerender(connected);
    await act(async () => button(mounted.container, "Save Automation").click());
    expect(client.saveAutomation).toHaveBeenCalledWith(expect.objectContaining({
      name: "Edited project check"
    }), projectSchedule.scheduleId);
  });

  it("shows an existing model group and clears it when the owner explicitly chooses Backend default", async () => {
    native.width = 900;
    const client = mobileClient(), owner = authoringOwner();
    for (const name of [capabilityNames.modelList, capabilityNames.modelSwitch]) {
      owner.backends[0]!.capabilities!.capabilities.push(create(CapabilitySchema, { name, support: CapabilitySupport.SUPPORTED,
        options: { kind: { case: "model", value: { providerAware: true, switchDuringSession: true } } } }));
    }
    const grouped = { ...projectSchedule, taskModelGroupId: "writers" };
    const { container } = mount(mobileState({ detail: grouped, schedules: [grouped] }, { owner }), client);
    act(() => button(container, "Edit").click());
    expect(container.textContent).toContain("Model group · writers");
    act(() => button(container, "Backend default").click());
    expect(container.textContent).not.toContain("Model group · writers");
    await act(async () => button(container, "Save Automation").click());
    expect(client.saveAutomation).toHaveBeenCalledWith(expect.objectContaining({ taskModelGroupId: undefined, model: undefined }), grouped.scheduleId);
  });

  it("keeps the mounted editor open while a save is in flight", async () => {
    native.width = 900;
    let resolveSave!: (value: MobileAutomationSchedule | undefined) => void;
    const client = mobileClient();
    vi.mocked(client.saveAutomation).mockReturnValueOnce(new Promise((resolve) => { resolveSave = resolve; }));
    const { container } = mount(mobileState({}, { owner: authoringOwner() }), client);

    act(() => button(container, "Edit").click());
    act(() => changeInput(input(container, "Automation name"), "Saving project check"));
    act(() => button(container, "Save Automation").click());

    expect(button(container, "Close editor").disabled).toBe(true);
    act(() => button(container, "Close editor").click());
    expect(native.alert).not.toHaveBeenCalled();

    await act(async () => resolveSave(projectSchedule));
    expect(container.textContent).not.toContain("Edit Automation");
  });

  it("previews generated tasks and submits the selected deletion disposition", async () => {
    native.width = 900;
    const client = mobileClient();
    const state = mobileState({
      selectedScheduleId: dialogueSchedule.scheduleId,
      detail: dialogueSchedule
    }, { owner: authoringOwner() });
    const { container } = mount(state, client);

    act(() => button(container, "Delete Automation").click());
    await act(async () => undefined);
    expect(client.prepareAutomationDeletion).toHaveBeenCalledWith(dialogueSchedule.scheduleId);
    expect(container.textContent).toContain("session-generated");
    act(() => button(container, "Archive tasks").click());
    await act(async () => button(container, "Confirm deletion").click());

    expect(client.deleteAutomation).toHaveBeenCalledWith(
      dialogueSchedule.scheduleId,
      "archive",
      expect.objectContaining({ generatedSessionIds: ["session-generated"], inflightCount: 1 })
    );
  });

  it("reviews a pending project file without existing schedules and asks before revoking", async () => {
    const client = mobileClient();
    const { container } = mount(mobileState({
      schedules: [], selectedScheduleId: undefined, detail: undefined, pendingProjectTargetIds: ["target"]
    }, { owner: authoringOwner() }), client);
    await act(async () => button(container, "Project files (1)").click());
    expect(container.textContent).toContain("Retired");
    act(() => button(container, "Add · Check (job)").click());
    expect(container.textContent).toContain("node check.mjs");
    act(() => button(container, "Revoke approval").click());
    expect(client.reconcileProjectAutomations).not.toHaveBeenCalled();
    const confirm = native.alert.mock.calls.at(-1)?.[2]?.[1] as { onPress?: () => void } | undefined;
    await act(async () => confirm?.onPress?.());
    expect(client.reconcileProjectAutomations).toHaveBeenCalledWith("target", expect.objectContaining({ revoke: true }));
  });

  it("exposes dedicated project and personal ownership actions", async () => {
    native.width = 900;
    const projectClient = mobileClient();
    const project = mount(mobileState({}, { owner: authoringOwner() }), projectClient);

    await act(async () => button(project.container, "Clone personal copy").click());
    await act(async () => button(project.container, "Review project").click());
    expect(projectClient.reconcileProjectAutomations).not.toHaveBeenCalled();
    await act(async () => button(project.container, "Approve changes").click());
    act(() => button(project.container, "Remove from project").click());
    const keepCopy = native.alert.mock.calls.at(-1)?.[2]?.[2] as { onPress?: () => void } | undefined;
    await act(async () => keepCopy?.onPress?.());
    expect(projectClient.cloneProjectAutomation).toHaveBeenCalledWith(projectSchedule.scheduleId, "Project check (copy)");
    expect(projectClient.reconcileProjectAutomations).toHaveBeenCalledWith(projectSchedule.targetId, {
      preview: expect.objectContaining({ configHash: "file", reviewToken: "token" }), revoke: false
    });
    expect(projectClient.removeProjectAutomation).toHaveBeenCalledWith(projectSchedule.scheduleId, true);

    act(() => root?.unmount());
    root = undefined;
    native.alert.mockReset();
    const personalClient = mobileClient();
    const personal = mount(mobileState({
      selectedScheduleId: dialogueSchedule.scheduleId,
      detail: dialogueSchedule
    }, { owner: authoringOwner() }), personalClient);
    act(() => button(personal.container, "Promote to project").click());
    const promote = native.alert.mock.calls[0]?.[2]?.[1] as { onPress?: () => void } | undefined;
    await act(async () => promote?.onPress?.());
    expect(personalClient.promoteAutomation).toHaveBeenCalledWith(dialogueSchedule.scheduleId);
  });

  it("rerenders list, detail, editor and deletion in all locales without replacing state or repeating authority", async () => {
    native.width = 900;
    const client = mobileClient();
    const connected = mobileState({}, { owner: authoringOwner() });
    const mounted = mount(connected, client);
    const locales = [
      { locale: "en", title: "Automations", open: "Open Automation Project check", edit: "Edit", name: "Automation name" },
      { locale: "zh-CN", title: "自动化", open: "打开自动化 Project check", edit: "编辑", name: "自动化名称" },
      { locale: "zh-TW", title: "自動化", open: "開啟自動化 Project check", edit: "編輯", name: "自動化名稱" },
      { locale: "ja", title: "自動化", open: "自動化 Project check を開く", edit: "編集", name: "自動化名" },
      { locale: "ko", title: "자동화", open: "자동화 Project check 열기", edit: "편집", name: "자동화 이름" }
    ] as const;

    for (const expectation of locales) {
      mounted.rerender(connected, expectation.locale);
      expect(mounted.container.textContent).toContain(expectation.title);
      expect(button(mounted.container, expectation.open)).toBeTruthy();
      expect(button(mounted.container, expectation.edit)).toBeTruthy();
    }
    act(() => button(mounted.container, "편집").click());
    act(() => changeInput(input(mounted.container, "자동화 이름"), "Locale-stable draft"));

    for (const expectation of locales) {
      mounted.rerender(connected, expectation.locale);
      expect(input(mounted.container, expectation.name).value).toBe("Locale-stable draft");
    }
    expect(client.openAutomations).not.toHaveBeenCalled();
    expect(client.selectAutomation).not.toHaveBeenCalled();
    expect(client.refreshAutomations).not.toHaveBeenCalled();
    expect(client.saveAutomation).not.toHaveBeenCalled();
    expect(client.runAutomation).not.toHaveBeenCalled();
    expect(client.loadAutomationWorktree).not.toHaveBeenCalled();

    act(() => root?.unmount());
    root = undefined;
    const deleteClient = mobileClient();
    const deletionState = mobileState({
      selectedScheduleId: dialogueSchedule.scheduleId,
      detail: dialogueSchedule
    }, { owner: authoringOwner() });
    const deletion = mount(deletionState, deleteClient);
    act(() => button(deletion.container, "Delete Automation").click());
    await act(async () => undefined);
    const deletionLabels = [
      { locale: "en", title: "Delete Automation", confirm: "Confirm deletion" },
      { locale: "zh-CN", title: "删除自动化", confirm: "确认删除" },
      { locale: "zh-TW", title: "刪除自動化", confirm: "確認刪除" },
      { locale: "ja", title: "自動化を削除", confirm: "削除を確定" },
      { locale: "ko", title: "자동화 삭제", confirm: "삭제 확인" }
    ] as const;
    for (const expectation of deletionLabels) {
      deletion.rerender(deletionState, expectation.locale);
      expect(deletion.container.textContent).toContain(expectation.title);
      expect(deletion.container.textContent).toContain("session-generated");
      expect(button(deletion.container, expectation.confirm)).toBeTruthy();
    }
    expect(deleteClient.prepareAutomationDeletion).toHaveBeenCalledTimes(1);
    expect(deleteClient.deleteAutomation).not.toHaveBeenCalled();
  });

  it("applies localized built-in template content while preserving the template's domain settings", async () => {
    const client = mobileClient();
    const state = mobileState({
      schedules: [], selectedScheduleId: undefined, detail: undefined, history: [], historyTotalSize: 0
    }, { owner: authoringOwner() });
    const { container } = mount(state, client, vi.fn(), "zh-CN");

    act(() => button(container, "新建").click());
    act(() => button(container, "领域雷达").click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("请输入模板参数：关注主题");
    act(() => changeInput(input(container, "模板参数"), "智能体安全"));
    act(() => button(container, "领域雷达").click());

    expect(input(container, "自动化名称").value).toBe("领域雷达");
    expect(input(container, "计划输入").value).toContain("围绕主题「智能体安全」");
    await act(async () => button(container, "创建自动化").click());
    expect(client.saveAutomation).toHaveBeenCalledWith(expect.objectContaining({
      name: "领域雷达",
      recurrence: "cron",
      expression: "0 9 * * 1-5",
      timeZone: "Asia/Shanghai",
      inputText: expect.stringContaining("智能体安全")
    }), undefined);
  });
});
