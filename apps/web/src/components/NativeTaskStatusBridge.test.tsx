// @vitest-environment jsdom

import { act } from "react";
import { remoteEntryToken } from "@joko/contracts";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { AppController } from "../controller.js";
import { DEFAULT_UI_PREFERENCES } from "../local-state.js";
import { emptySnapshot, type ConnectionProfile, type Locale, type SessionView } from "../model.js";
import { NativeTaskStatusBridge } from "./NativeTaskStatusBridge.js";

let root: Root | undefined;

beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); });

afterEach(async () => {
  if (root !== undefined) await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  Reflect.deleteProperty(window, "jokoDesktop");
  vi.unstubAllGlobals();
});

it("waits for the original connection refresh before publishing again on native resume", async () => {
  const publish = vi.fn<JokoDesktopApi["nativeTaskStatus"]["publish"]>(async () => undefined);
  let request!: (refresh: boolean) => void;
  let finish!: () => void;
  const refresh = vi.fn<AppController["refresh"]>(() => new Promise(resolve => { finish = resolve; }));
  Object.defineProperty(window, "jokoDesktop", { configurable: true, value: {
    capabilities: ["native.taskStatus"], nativeTaskStatus: {
      publish, setVisibleSessions: vi.fn(async () => undefined), onAction: () => () => undefined,
      onSettingsChanged: () => () => undefined, getSettings: async () => ({ enabled: true }),
      onProjectionRequested: (listener: (refresh: boolean) => void) => { request = listener; return () => undefined; }
    }
  } });
  const base = controller("en");
  const profile: ConnectionProfile = { id: "profile", serverId: "node", deviceId: "desktop", name: "Local", origin: "https://node.example" };
  const current: AppController = { ...base, refresh, state: { ...base.state, activeProfile: profile, profiles: [profile], connectionState: "connected", connectionGeneration: 1 } };
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const render = (value: AppController) => act(async () => root?.render(<NativeTaskStatusBridge controller={value} ownsProjection visibleSessionIds={[]} />));
  await render(current);
  publish.mockClear();
  await act(async () => request(true));
  expect(refresh).toHaveBeenCalledOnce();
  await render({ ...current, state: { ...current.state, effectiveLocale: "zh-CN" } });
  expect(publish).not.toHaveBeenCalled();
  await act(async () => finish());
  expect(publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ locale: "zh-CN" }));
});

it("publishes only the concrete effective locale, including the unmount tombstone", async () => {
  const publish = vi.fn(async () => undefined);
  Object.defineProperty(window, "jokoDesktop", {
    configurable: true,
    value: {
      capabilities: ["native.taskStatus"],
      nativeTaskStatus: {
        getSettings: vi.fn(async () => ({ enabled: true })),
        onSettingsChanged: vi.fn(() => vi.fn()),
        publish,
        setVisibleSessions: vi.fn(async () => undefined),
        onAction: vi.fn(() => vi.fn())
      }
    } as unknown as JokoDesktopApi
  });
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<NativeTaskStatusBridge
      controller={controller("zh-CN")}
      ownsProjection
      visibleSessionIds={[]}
    />);
  });
  expect(publish).toHaveBeenCalledWith(expect.objectContaining({ locale: "zh-CN" }));
  expect(publish).not.toHaveBeenCalledWith(expect.objectContaining({ locale: "system" }));

  await act(async () => {
    root?.render(<NativeTaskStatusBridge
      controller={controller("en-XA")}
      ownsProjection
      visibleSessionIds={[]}
    />);
  });
  expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ locale: "en-XA" }));

  await act(async () => root?.unmount());
  root = undefined;
  expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({
    ownerId: "renderer-unmounted",
    locale: "en-XA"
  }));
});

it("blocks native archive on preview failure, lets the user retry, and confirms only the refreshed schedule", async () => {
  const publish = vi.fn<JokoDesktopApi["nativeTaskStatus"]["publish"]>(async () => undefined);
  const finishCompletion = vi.fn(async () => undefined);
  let dispatch!: (action: JokoDesktopNativeTaskStatusAction) => void;
  Object.defineProperty(window, "jokoDesktop", { configurable: true, value: {
    capabilities: ["native.taskStatus"], nativeTaskStatus: {
      getSettings: async () => ({ enabled: true }), onSettingsChanged: () => vi.fn(), publish, finishCompletion,
      setVisibleSessions: vi.fn(async () => undefined),
      onAction: (listener: typeof dispatch) => { dispatch = listener; return vi.fn(); }
    }
  } });
  const session: SessionView = { id: "task", backendId: "backend", targetId: "target", name: "Original task",
    state: "idle", generation: 2n, archived: false, pinned: false, fastMode: false, permissionMode: "ask", planMode: false,
    updatedAt: 10, attention: { kind: "done", unread: true, updatedAt: 10, subjectCursor: { opaqueToken: "4", generation: 2n, sequence: 4n },
      attentionCursor: { opaqueToken: "5", generation: 2n, sequence: 5n }, readThroughCursor: { opaqueToken: "0", generation: 2n, sequence: 0n } } };
  const profile: ConnectionProfile = { id: "profile", serverId: "node", deviceId: "desktop", name: "Local", origin: "https://node.example" };
  const archive = vi.fn(async () => undefined);
  const readArchivePreview = vi.fn(async () => ({ hasWorktree: true, gitOperation: true, dirty: true, activeBoundScheduleCount: 1,
    activeBoundScheduleNames: ["Nightly review"], archiveConfirmation: "b".repeat(64) })).mockRejectedValueOnce(new Error("offline"));
  const base = controller("en");
  const current: AppController = { ...base, nativeTaskStatusCompletionSource: () => ({
    session, readArchivePreview, archive, isCurrent: () => true, markRead: vi.fn()
  }), state: { ...base.state, connectionState: "connected", activeProfile: profile,
    profiles: [profile], connectionGeneration: 1, snapshot: { ...emptySnapshot(), generation: 3n, sessions: [session] } } };
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root?.render(<NativeTaskStatusBridge controller={current} ownsProjection visibleSessionIds={[]} />));
  const entry = publish.mock.lastCall![0].sessions[0]!, entryToken = remoteEntryToken(entry);
  await act(async () => dispatch({ kind: "completion", action: "archive", sessionId: entry.sessionId, entryToken }));
  const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>(".modal__actions button")]
    .find(candidate => candidate.textContent?.trim() === text)!;
  expect(document.body.textContent).toContain("Active automation bindings could not be verified");
  expect(button("Archive task").disabled).toBe(true);
  expect(archive).not.toHaveBeenCalled();
  expect(finishCompletion).not.toHaveBeenCalled();
  await act(async () => button("Retry").click());
  expect(readArchivePreview).toHaveBeenCalledTimes(2);
  expect(document.body.textContent).toContain("Nightly review");
  expect(document.body.textContent).toContain("Git operations or unresolved conflicts");
  expect(document.body.textContent).not.toContain("Workspaces with uncommitted changes");
  expect(document.body.textContent).not.toContain("Active automation bindings could not be verified");
  expect(archive).not.toHaveBeenCalled();
  await act(async () => button("Archive task").click());
  expect(archive).toHaveBeenCalledExactlyOnceWith("b".repeat(64));
  expect(finishCompletion).toHaveBeenCalledExactlyOnceWith(entry.sessionId, entryToken, true);
  expect(document.querySelector(".modal__actions")).toBeNull();
});

it("keeps an observed archived completion retired after restore and publishes a fresh turn as error priority expires", async () => {
  const publish = vi.fn<JokoDesktopApi["nativeTaskStatus"]["publish"]>(async () => undefined);
  Object.defineProperty(window, "jokoDesktop", {
    configurable: true,
    value: { capabilities: ["native.taskStatus"], nativeTaskStatus: {
      getSettings: vi.fn(async () => ({ enabled: true })), onSettingsChanged: vi.fn(() => vi.fn()), publish,
      setVisibleSessions: vi.fn(async () => undefined), onAction: vi.fn(() => vi.fn())
    } } as unknown as JokoDesktopApi
  });
  const container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  const profile: ConnectionProfile = { id: "profile", serverId: "node", deviceId: "desktop", name: "Local", origin: "https://node.example" };
  const original: SessionView = { id: "task", backendId: "backend", targetId: "target", name: "Original task",
    state: "idle", generation: 2n, archived: false, pinned: false, fastMode: false, permissionMode: "ask", planMode: false,
    updatedAt: 10, attention: { kind: "done", unread: true, updatedAt: 10, subjectCursor: { opaqueToken: "4", generation: 2n, sequence: 4n },
      attentionCursor: { opaqueToken: "5", generation: 2n, sequence: 5n }, readThroughCursor: { opaqueToken: "0", generation: 2n, sequence: 0n } } };
  const show = async (session: SessionView, source = profile) => {
    const base = controller("en");
    const connected: AppController = { ...base, state: { ...base.state, connectionState: "connected", activeProfile: source,
      profiles: [source], connectionGeneration: 1, snapshot: { ...emptySnapshot(), generation: 3n, sessions: [session] } } };
    await act(async () => root?.render(<NativeTaskStatusBridge controller={connected} ownsProjection visibleSessionIds={[]} />));
    return publish.mock.lastCall?.[0].sessions;
  };
  expect(await show(original)).toMatchObject([{ title: "Original task", phase: "completed" }]);
  for (const state of ["running", "waiting", "retrying"] as const) {
    const active = await show({ ...original, state, activeRunStartedAt: 11, updatedAt: 11 });
    expect(active).toMatchObject([{ phase: "running", startedAt: 11 }]);
    expect(active?.[0]).not.toHaveProperty("completionIdentity");
  }
  expect(await show({ ...original, updatedAt: 11 })).toMatchObject([
    { phase: "completed", completionIdentity: '["4","2","5","2"]' }
  ]);
  expect(await show({ ...original, state: "running", updatedAt: 11, attention: { ...original.attention!, kind: "error" } }))
    .toMatchObject([{ phase: "error" }]);
  vi.useFakeTimers();
  try {
    const attention = { ...original.attention!, kind: "error" as const, errorExpiresAt: Date.now() + 100 };
    expect(await show({ ...original, state: "running", attention })).toMatchObject([{ phase: "error" }]);
    await act(async () => vi.advanceTimersByTimeAsync(99));
    expect(publish.mock.lastCall?.[0].sessions).toMatchObject([{ phase: "error" }]);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(publish.mock.lastCall?.[0].sessions).toMatchObject([{ phase: "running" }]);
    expect(await show({ ...original, state: "error", attention })).toEqual([]);
    expect(attention.unread).toBe(true);
  } finally { vi.useRealTimers(); }
  expect(await show({ ...original, archived: true, updatedAt: 11 })).toEqual([]);
  expect(await show({ ...original, updatedAt: 11 })).toEqual([]);
  expect(original.attention?.unread).toBe(true);
  expect(await show({ ...original, state: "running", updatedAt: 12 })).toMatchObject([{ phase: "running" }]);
  expect(await show({ ...original, updatedAt: 20, attention: { ...original.attention!, updatedAt: 20,
    subjectCursor: { opaqueToken: "8", generation: 2n, sequence: 8n }, attentionCursor: { opaqueToken: "9", generation: 2n, sequence: 9n } } }))
    .toMatchObject([{ phase: "completed", completionIdentity: '["8","2","9","2"]' }]);
  expect(await show(original, { ...profile, id: "second", serverId: "second-node" })).toMatchObject([{ phase: "completed" }]);
});

function controller(effectiveLocale: Locale): AppController {
  return {
    state: {
      ready: true,
      connectionState: "disconnected",
      profiles: [],
      machineCaches: [],
      machinePresenceByProfile: {},
      discoveredNodes: [],
      discoveryState: "idle",
      managedOrchestratorStatus: undefined,
      automaticConnectionAvailable: false,
      snapshot: emptySnapshot(),
      route: { kind: "session" },
      preferences: DEFAULT_UI_PREFERENCES,
      systemLocale: "zh-CN",
      effectiveLocale,
      extensionNotifications: []
    },
    navigate: vi.fn()
  } as unknown as AppController;
}
