// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { emptyMobileAutomationsState } from "./mobile-automation";
import type { MobileClient, MobileState } from "./mobile-client";
import { widgetComputer } from "./mobile-widget-usage";
import { homeSurfaceOwner, useMobileHomeSurfaces } from "./mobile-home-surfaces";
import { emptyMobilePartnerPrivateState } from "./mobile-partner-private";
import { emptyMobileFilesState } from "./workspace-files";

type RefreshEvent = { id: string; expired: boolean };
const native = vi.hoisted(() => ({
  apply: vi.fn(async (_sequence: number, _owner: string | null, _usage: string | null, _task: string | null, _start: boolean) => {}),
  pendingWidgetRefresh: vi.fn<() => Promise<string | null>>(),
  completeWidgetRefresh: vi.fn(async (_id: string, _sequence: number, _owner: string | null, _usage: string | null) => {}),
  addListener: vi.fn<(_name: string, listener: (event: RefreshEvent) => void) => { remove(): void }>()
}));
vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));
vi.mock("expo-modules-core", () => ({ requireOptionalNativeModule: () => native }));

const pairedState: MobileState = {
  status: "offline", busy: false, connectionMode: "saved", activeProfileId: "profile",
  saved: [{ profileId: "profile", serverId: "server", connectionId: "connection", deviceId: "phone", credentialState: "available",
    origin: "https://paired.test", displayName: "Computer", automatic: true, pendingOperations: [] }],
  discoveryState: "idle", nearby: [], older: [], live: [], liveStatus: "paused", historyBusy: false, historyEnd: false,
  pending: [], homeSearchQuery: "", homeSearchFilter: "active", homeSearchStatus: "idle", homeSearchMatches: [],
  files: emptyMobileFilesState(), automations: emptyMobileAutomationsState(), partnerPrivate: emptyMobilePartnerPrivateState()
};

it("refreshes again in the same background session after iOS expires the previous widget request", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(document.createElement("div"));
  const pending = Promise.withResolvers<string | null>();
  const firstRead = Promise.withResolvers<void>();
  const remove = vi.fn();
  native.pendingWidgetRefresh.mockReturnValue(pending.promise);
  native.addListener.mockReturnValue({ remove });
  const verify = vi.fn(async () => {});
  const source = { key: "connection", catalog: "models", providers: [], readUsage: async () => undefined, readQuota: async () => undefined };
  const read = vi.fn<MobileClient["homeSurfaceBackgroundUsage"]>()
    .mockImplementationOnce(async () => { await firstRead.promise; return { source, verify }; })
    .mockResolvedValue({ source, verify });
  function Screen() {
    useMobileHomeSurfaces({ homeSurfaceBackgroundUsage: read } as unknown as MobileClient, pairedState, "en", false);
    return null;
  }
  try {
    await act(async () => { root.render(<Screen />); });
    const notify = native.addListener.mock.calls[0]![1];
    notify({ id: "first", expired: false });
    expect(read).toHaveBeenCalledTimes(1);
    const firstSignal = read.mock.calls[0]![0];
    notify({ id: "first", expired: true });
    expect(firstSignal.aborted).toBe(true);
    await act(async () => {
      notify({ id: "next", expired: false });
      notify({ id: "next", expired: false });
      notify({ id: "first", expired: true });
      pending.resolve("first");
    });
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[1]![0].aborted).toBe(false);
    const owner = homeSurfaceOwner(pairedState);
    expect(native.completeWidgetRefresh).toHaveBeenCalledWith("next", expect.any(Number), owner, expect.any(String));
    const projection = native.completeWidgetRefresh.mock.calls.find(([id]) => id === "next")![3]!;
    expect(JSON.parse(projection)).toMatchObject({ owner, locale: "en" });
    await act(async () => { firstRead.resolve(); });
    expect(native.completeWidgetRefresh).toHaveBeenCalledWith("first", expect.any(Number), null, null);
  } finally {
    firstRead.resolve();
    await act(async () => root.unmount());
  }
  expect(remove).toHaveBeenCalledOnce();
});

it("withdraws a pinned widget on roster change and blocks the older foreground response from restoring it", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(document.createElement("div"));
  const owner = pairedState.saved[0]!;
  const pinned = { ...owner, profileId: "office", origin: "https://office.example" };
  const widgetUsage = { mode: "pinned" as const, owner: widgetComputer(owner), computers: [widgetComputer(pinned)] };
  const scope = { ...pairedState, saved: [owner, pinned], widgetUsage };
  const gate = Promise.withResolvers<void>();
  const signalRead: AbortSignal[] = [];
  let key = "read-one";
  const source = { providers: [], readUsage: async () => undefined, readQuota: async () => undefined };
  const client = { homeSurfaceUsage: () => ({ ...source, key, catalog: "same-models", select: async (signal: AbortSignal) => {
    signalRead.push(signal);
    if (signalRead.length === 1) { await gate.promise; return { ...source, deviceName: "Retired" }; }
    return source;
  } }) } as unknown as MobileClient;
  function Screen({ state }: { state: MobileState }) {
    useMobileHomeSurfaces(client, state, "en", true);
    return null;
  }
  native.apply.mockClear();
  try {
    await act(async () => { root.render(<Screen state={scope} />); });
    expect(signalRead).toHaveLength(1);
    native.apply.mockClear();
    key = "withdrawn";
    await act(async () => { root.render(<Screen state={{ ...scope, saved: [owner] }} />); });
    expect(signalRead[0]?.aborted).toBe(true);
    expect(native.apply.mock.calls[0]?.slice(1, 3)).toEqual([homeSurfaceOwner(scope), ""]);
    await act(async () => gate.resolve());
    expect(JSON.stringify(native.apply.mock.calls)).not.toContain("Retired");
  } finally { gate.resolve(); await act(async () => root.unmount()); }
});

it.each([false, true])("completes pending widget refreshes when there is no background owner, foreground %s", async foreground => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(document.createElement("div"));
  const id = `inactive-widget-${foreground}`;
  native.pendingWidgetRefresh.mockResolvedValue(id);
  native.addListener.mockReturnValue({ remove: vi.fn() });
  const read = vi.fn();
  const client = { homeSurfaceBackgroundUsage: read } as unknown as MobileClient;
  function Screen() {
    useMobileHomeSurfaces(client, foreground ? pairedState : { ...pairedState, activeProfileId: undefined, saved: [] }, "en", foreground);
    return null;
  }
  try {
    await act(async () => { root.render(<Screen />); });
    expect(native.completeWidgetRefresh).toHaveBeenCalledWith(id, expect.any(Number), null, null);
    expect(read).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); }
});
