// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { ExtensionLiveScreenGeometryChangedSchema, ExtensionLiveScreenLeaseSchema, ExtensionLiveScreenSchema, WatchExtensionLiveScreenResponseSchema,
  type OpenExtensionLiveScreenRequestSchema, type SendExtensionLiveScreenInputRequestSchema } from "@joko/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MobileExtensionLiveScreen } from "./MobileExtensionLiveScreen";
import { useMobileExtensionLiveScreens, type MobileTaskLiveScreenSource } from "./mobile-extension-live-screens";
import type { MobileInteractionSheetColors } from "./MobileInteractionSheet";

type Notification = (status: string, leaseId?: string) => void;
interface Surface {
  testID?: string;
  style?: { width?: number; height?: number; left?: number; top?: number };
  onLayout?(value: unknown): void;
  onTouchStart?(value: unknown): void;
  onTouchMove?(value: unknown): void;
  onTouchEnd?(value: unknown): void;
}
const state = vi.hoisted(() => ({ listeners: new Set<(value: string) => void>(), app: "active", native: true,
  notify: undefined as Notification | undefined, window: { width: 390, height: 844 }, views: new Map<string, Surface>() }));
vi.mock("./MobilePluginScreenPresentation", async () => {
  const { createElement: h } = await import("react");
  function Presentation({ sample, onPresentation }: {
    sample: { uri: string; leaseId: string; start: boolean };
    onPresentation(value: { nativeEvent: { leaseId: string; status: string } }): void;
  }) {
    state.notify = (status, leaseId = sample.leaseId) => onPresentation({ nativeEvent: { status, leaseId } });
    return h("div", { "data-lease": sample.leaseId, "data-sample": sample.uri, "data-start": String(sample.start) });
  }
  return { get MobilePluginScreenPresentation() { return state.native ? Presentation : null; } };
});
vi.mock("react-native", async () => {
  const { createElement: h } = await import("react");
  const View = (props: Surface & { children?: ReactNode }) => {
    if (props.testID) state.views.set(props.testID, props);
    return h("div", { "data-surface": props.testID }, props.children);
  };
  return {
    View, Text: View, Modal: View, ScrollView: View, ActivityIndicator: View, TextInput: View,
    useWindowDimensions: () => state.window,
    Image: ({ source }: { source: { uri: string } }) => h("img", { src: source.uri }),
    Pressable: ({ children, disabled, onPress }: { children?: ReactNode; disabled?: boolean; onPress?: () => void }) =>
      h("button", { disabled, onClick: onPress }, children),
    StyleSheet: { create: <T,>(input: T) => input, hairlineWidth: 1 },
    AppState: { get currentState() { return state.app; }, addEventListener(_type: string, handler: (value: string) => void) {
      state.listeners.add(handler); return { remove() { state.listeners.delete(handler); } };
    } }
  };
});
vi.mock("react-native-safe-area-context", async () => ({ SafeAreaView: (await import("react-native")).View }));

let root: Root, host: HTMLElement;
beforeEach(() => {
  state.app = "active"; state.native = true; state.notify = undefined;
  state.views.clear(); state.window = { width: 390, height: 844 };
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("section"); document.body.appendChild(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); vi.useRealTimers(); });

function discovery() {
  vi.useFakeTimers();
  const phone = create(ExtensionLiveScreenSchema, { extensionId: "phone-view", extensionRevision: { value: 3n },
    screenId: "phone", name: "Phone" });
  const list = vi.fn(async (_request: unknown, _options: { signal: AbortSignal }) => ({ screens: [phone] }));
  function Entries({ ownerKey }: { ownerKey: string }) {
    const screens = useMobileExtensionLiveScreens({
      ownerKey, sessionId: "task", generation: 7n, assertCurrent() {}, presentationScope: ownerKey,
      canContinuePresentation: () => false,
      api: { listExtensionLiveScreens: list } as unknown as MobileTaskLiveScreenSource["api"]
    });
    return <span>{screens.map(item => item.name).join(" ")}</span>;
  }
  const mount = (ownerKey = "original") => act(async () => root.render(<Entries ownerKey={ownerKey} />));
  const elapsed = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const application = (value: string) => act(async () => {
    state.app = value;
    for (const listener of state.listeners) listener(value);
  });
  return { phone, list, mount, elapsed, application };
}

it("polls visible and idle task screens separately and backs off only consecutive transient failures", async () => {
  const { list, mount, elapsed } = discovery();
  list.mockResolvedValueOnce({ screens: [] });
  await mount();
  expect(host.textContent).toBe("");
  await elapsed(29_999);
  expect(list).toHaveBeenCalledTimes(1);
  await elapsed(1);
  expect(host.textContent).toBe("Phone");
  for (const delay of [15_000, 15_000, 30_000, 60_000, 120_000]) {
    const calls = list.mock.calls.length;
    list.mockRejectedValueOnce(new ConnectError("transient", Code.Unavailable));
    await elapsed(delay - 1);
    expect(list).toHaveBeenCalledTimes(calls);
    await elapsed(1);
    expect(list).toHaveBeenCalledTimes(calls + 1);
    expect(host.textContent).toBe("");
  }
  await elapsed(120_000);
  expect(host.textContent).toBe("Phone");
  list.mockRejectedValueOnce(new ConnectError("transient", Code.Unavailable));
  await elapsed(15_000);
  expect(host.textContent).toBe("");
  await elapsed(15_000);
  expect(host.textContent).toBe("Phone");
});

it("drops delayed phone discovery across background and stops after denial until the task authority changes", async () => {
  const { phone, list, mount, elapsed, application } = discovery();
  state.app = "background";
  await mount();
  await elapsed(30_000);
  expect(list).not.toHaveBeenCalled();
  let finish!: () => void;
  list.mockImplementationOnce(async () => {
    await new Promise<void>(resolve => { finish = resolve; });
    return { screens: [phone] };
  });
  await application("active");
  await application("active");
  expect(list).toHaveBeenCalledTimes(1);
  await application("inactive");
  expect(list.mock.calls[0]![1].signal.aborted).toBe(true);
  list.mockRejectedValueOnce(new ConnectError("denied", Code.PermissionDenied));
  await application("active");
  await act(async () => finish());
  await elapsed(240_000);
  await application("background");
  await application("active");
  expect(host.textContent).toBe("");
  expect(list).toHaveBeenCalledTimes(2);
  await mount("reconnected");
  expect(list).toHaveBeenCalledTimes(3);
  expect(host.textContent).toBe("Phone");
});

async function fixture(legacy = false, remembered = false, orientation = false) {
  const screen = create(ExtensionLiveScreenSchema, { extensionId: "phone-view", extensionRevision: { value: 3n }, name: "Phone",
    screenId: "phone", extensionName: "Device", platform: "android" });
  const order: string[] = [];
  let number = 0;
  const open = vi.fn(async (value: MessageInitShape<typeof OpenExtensionLiveScreenRequestSchema>) => {
    const leaseId = "lease-" + ++number;
    order.push("open " + leaseId);
    return { lease: create(ExtensionLiveScreenLeaseSchema, { leaseId, sessionId: value.sessionId, screen, width: 100, height: 150,
      maxTouches: 2, keyboard: true, control: value.control, ...(!legacy && value.video ? { video: value.video } : {}),
      buttons: orientation ? [{ buttonId: "orientation-landscape", label: "Landscape" },
        { buttonId: "orientation-portrait", label: "Portrait" }, { buttonId: "rotate-right", label: "Rotate right" }] : [] }) };
  });
  const close = vi.fn(async ({ leaseId }: { leaseId: string }) => { order.push("close " + leaseId); return { closed: true }; });
  const send = vi.fn(async (value: MessageInitShape<typeof SendExtensionLiveScreenInputRequestSchema>) => ({ sequence: value.sequence }));
  const rotation = Promise.withResolvers<void>();
  async function* watch(_request: unknown, { signal }: { signal: AbortSignal }) {
    yield create(WatchExtensionLiveScreenResponseSchema, { frame: Uint8Array.of(1, 2, 3), mediaType: "image/png",
      width: 100, height: 150, geometryRevision: legacy ? 0 : 1 });
    yield create(WatchExtensionLiveScreenResponseSchema, { frame: Uint8Array.of(3, 2, 1), mediaType: "image/jpeg",
      width: 150, height: 100, geometryRevision: legacy ? 0 : 2 });
    const closed = new Promise<void>(resolve => signal.aborted ? resolve() : signal.addEventListener("abort", () => resolve(), { once: true }));
    await Promise.race([closed, rotation.promise]);
    if (!signal.aborted) {
      yield create(WatchExtensionLiveScreenResponseSchema, { frame: Uint8Array.of(4, 5), mediaType: "image/png",
        width: 100, height: 150, geometryRevision: 3 });
      await closed;
    }
  }
  const canContinuePresentation = vi.fn(() => true);
  const source: MobileTaskLiveScreenSource = {
    ownerKey: "original", sessionId: "task", generation: 7n, assertCurrent() {},
    presentationScope: "original-binding", canContinuePresentation,
    api: { openExtensionLiveScreen: open, closeExtensionLiveScreen: close, watchExtensionLiveScreen: watch,
      sendExtensionLiveScreenInput: send } as unknown as MobileTaskLiveScreenSource["api"]
  };
  const onPresentationChange = vi.fn(), onClose = vi.fn();
  const preferences = { getItem: vi.fn(async (_key: string) => remembered ? "true" : null),
    setItem: vi.fn(async (_key: string, _value: string) => {}) };
  const mount = async (locale: "en" | "zh-CN" = "en") => act(async () => root.render(<MobileExtensionLiveScreen
    screen={screen} locale={locale} source={source} colors={{} as MobileInteractionSheetColors} preferences={preferences}
    onPresentationChange={onPresentationChange} onClose={onClose} />));
  const click = async (name: string) => {
    const button = Array.from(host.querySelectorAll("button")).find(node => node.textContent === name);
    if (!button || button.disabled) throw new Error("Missing screen control " + name);
    await act(async () => button.click());
  };
  await mount();
  const application = async (value: string) => act(async () => {
    state.app = value;
    for (const listener of state.listeners) listener(value);
  });
  return { order, open, close, send, rotation, click, mount, application, canContinuePresentation, onPresentationChange, onClose, preferences };
}

it.each(["before", "after", "wrong lease", "unknown"] as const)(
  "keeps the original viewer only for an unattempted touch on the retired geometry (%s)", async mode => {
    const { click, open, send, rotation, close } = await fixture();
    await click("Control screen");
    const view = (name: string) => state.views.get("extension.screen" + name)!;
    await act(async () => view("Viewport").onLayout!({ nativeEvent: { layout: { width: 300, height: 400 } } }));
    const point = { nativeEvent: { changedTouches: [{ locationX: 120, locationY: 100, identifier: 1 }] } };
    await act(async () => view("Frame").onTouchStart!(point));
    const input = Promise.withResolvers<never>();
    send.mockImplementationOnce(() => input.promise);
    await act(async () => view("Frame").onTouchEnd!(point));
    expect(send.mock.calls[1]![0]).toMatchObject({ sequence: 2n, geometryRevision: 2,
      events: [{ event: { case: "touch", value: { touches: [{ phase: "up" }] } } }] });
    if (mode === "after") await act(async () => rotation.resolve());
    await act(async () => input.reject(new ConnectError("Rejected", Code.FailedPrecondition, undefined, mode === "unknown" ? [] : [{
      desc: ExtensionLiveScreenGeometryChangedSchema,
      value: { leaseId: mode === "wrong lease" ? "other" : "lease-2", sequence: 2n, geometryRevision: 3 }
    }])));
    if (mode === "wrong lease" || mode === "unknown") {
      expect(host.textContent).toContain("disconnected");
      expect(close).toHaveBeenCalledTimes(2);
      return;
    }
    expect(host.textContent).not.toContain("disconnected");
    if (mode === "before") {
      await click("Enter");
      expect(send).toHaveBeenCalledTimes(2);
      await act(async () => rotation.resolve());
    }
    expect(host.querySelector("img")?.src).toBe("data:image/png;base64,BAU=");
    await click("Enter");
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.calls[2]![0]).toMatchObject({ leaseId: "lease-2", sequence: 2n, geometryRevision: 3,
      events: [{ event: { case: "key", value: { code: "Enter" } } }] });
    expect(open).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(1);
  });

it("reopens the original plugin screen with video preferences and sends only the displayed geometry", async () => {
  const { open, order, close, send, click, mount } = await fixture();
  expect(host.querySelector("img")?.src).toBe("data:image/jpeg;base64,AwIB");
  expect(open.mock.calls[0]![0]).toMatchObject({ sessionId: "task", expectedSessionGeneration: 7n, expectedRevision: { value: 3n },
    screenId: "phone", control: false, video: { fps: 30, quality: "auto" } });
  expect(host.textContent).not.toContain("Enter");
  await click("Display settings");
  await click("60 FPS");
  expect(order).toEqual(["open lease-1", "close lease-1", "open lease-2"]);
  await click("Display settings");
  await click("Data saver");
  await click("Control screen");
  expect(open.mock.calls.at(-1)![0]).toMatchObject({ control: true, video: { fps: 60, quality: "saver" } });
  await click("Enter");
  expect(send.mock.calls[0]![0]).toMatchObject({ leaseId: "lease-4", sequence: 1n, geometryRevision: 2,
    events: [{ event: { case: "key", value: { code: "Enter" } } }] });
  await mount("zh-CN");
  await click("显示设置");
  await click("高清");
  expect(open.mock.calls.at(-1)![0]).toMatchObject({ control: true, video: { fps: 60, quality: "hd" } });
  expect(send).toHaveBeenCalledTimes(1);
  await act(async () => { for (const listener of state.listeners) listener("background"); });
  expect(close).toHaveBeenCalledWith({ leaseId: "lease-5" }, expect.anything());
  expect(open).toHaveBeenCalledTimes(5);
});

it("retains legacy PNG and JPEG viewing without claiming unnegotiated plugin settings", async () => {
  const { click, send } = await fixture(true);
  expect(host.textContent).not.toContain("Display settings");
  await click("Control screen");
  await click("Backspace");
  expect(send.mock.calls[0]![0]).toMatchObject({ sequence: 1n, geometryRevision: 0 });
});

it("closes control before arming view-only Picture in Picture and retires it when the system stops", async () => {
  const { click, order, open, send, application, onPresentationChange, onClose, preferences } = await fixture();
  await click("Control screen");
  await click("Display settings");
  await click("Enable Picture in Picture");
  expect(order).toEqual(["open lease-1", "close lease-1", "open lease-2", "close lease-2", "open lease-3"]);
  expect(open.mock.calls.at(-1)![0]).toMatchObject({ control: false, sessionId: "task" });
  expect(host.querySelector("[data-lease=lease-3]")?.getAttribute("data-sample")).toBe("data:image/jpeg;base64,AwIB");
  expect(host.textContent).not.toContain("Control screen");
  expect(host.textContent).not.toContain("Enter");
  expect(preferences.setItem).toHaveBeenCalledWith(preferences.getItem.mock.calls[0]![0], "true");
  await act(async () => state.notify!("ready", "lease-2"));
  expect(onPresentationChange).not.toHaveBeenCalled();
  await act(async () => state.notify!("ready"));
  await click("Start now");
  expect(host.querySelector("[data-start=true]")).toBeTruthy();
  await application("inactive");
  await application("background");
  await act(async () => state.notify!("active"));
  expect(onPresentationChange.mock.calls).toEqual([[true]]);
  expect(order.at(-1)).toBe("open lease-3");
  await act(async () => state.notify!("stopped"));
  expect(onPresentationChange.mock.calls).toEqual([[true], [false]]);
  expect(order.at(-1)).toBe("close lease-3");
  expect(send).not.toHaveBeenCalled();
  expect(onClose).toHaveBeenCalledOnce();
});

it("allows only a confirmed presentation to survive background and limits automatic handoff to four seconds", async () => {
  vi.useFakeTimers();
  const { application, close, send, onPresentationChange } = await fixture(false, true);
  await act(async () => state.notify!("ready"));
  await application("background");
  await act(async () => vi.advanceTimersByTimeAsync(3999));
  expect(close).not.toHaveBeenCalled();
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(close).toHaveBeenCalledOnce();
  expect(onPresentationChange.mock.calls).toEqual([[true], [false]]);
  await act(async () => state.notify!("active"));
  expect(onPresentationChange).toHaveBeenCalledTimes(2);
  expect(send).not.toHaveBeenCalled();
});

it("rejects stale native callbacks and revocation without re-opening a lease or preserving controls", async () => {
  const { click, application, open, close, canContinuePresentation, onPresentationChange, preferences } = await fixture(false, true);
  const stale = state.notify!;
  await click("Turn off Picture in Picture");
  expect(preferences.setItem).toHaveBeenCalledWith(preferences.getItem.mock.calls[0]![0], "false");
  await click("Display settings");
  await click("Enable Picture in Picture");
  await act(async () => stale("active"));
  expect(onPresentationChange).not.toHaveBeenCalled();
  await act(async () => state.notify!("ready"));
  canContinuePresentation.mockReturnValue(false);
  await application("inactive");
  expect(onPresentationChange.mock.calls).toEqual([[true], [false]]);
  expect(close).toHaveBeenCalledOnce();
  expect(open).toHaveBeenCalledOnce();
  expect(host.querySelector("[data-lease]")).toBeNull();
});

it("returns to the same inline lease on native failure and never uses an unconfirmed background preference", async () => {
  const { click, close, application, onPresentationChange } = await fixture(false, true);
  await act(async () => state.notify!("failed"));
  expect(host.textContent).toContain("Picture in Picture is unavailable");
  expect(host.querySelector("img")?.src).toBe("data:image/jpeg;base64,AwIB");
  expect(close).not.toHaveBeenCalled();
  await click("Display settings");
  await click("Enable Picture in Picture");
  await application("background");
  expect(onPresentationChange).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});

it("keeps an unavailable native presentation out of display settings", async () => {
  state.native = false;
  const { click, preferences } = await fixture(false, true);
  await click("Display settings");
  expect(preferences.getItem).not.toHaveBeenCalled();
  expect(host.textContent).not.toContain("Picture in Picture");
  expect(host.querySelector("img")).toBeTruthy();
});

it("fits, fills and zooms locally, releases active contacts and maps input inside the displayed crop", async () => {
  const { click, open, send, mount } = await fixture();
  await click("Control screen");
  const view = (name: string) => state.views.get("extension.screen" + name)!;
  const points = (...positions: number[][]) => {
    const touches = positions.map(([locationX, locationY], identifier) => ({ locationX, locationY, identifier }));
    return { nativeEvent: { touches, changedTouches: touches } };
  };
  await act(async () => view("Viewport").onLayout!({ nativeEvent: { layout: { width: 300, height: 400 } } }));
  expect(view("Frame").style).toMatchObject({ left: 0, top: 100, width: 300, height: 200 });
  await click("Display settings");
  await click("Fill");
  expect(view("Frame").style).toMatchObject({ left: -150, top: 0, width: 600, height: 400 });
  await act(async () => view("Frame").onTouchStart!(points([150, 100])));
  expect(send.mock.calls[0]![0]).toMatchObject({ geometryRevision: 2,
    events: [{ event: { case: "touch", value: { touches: [{ phase: "down", x: 0.25, y: 0.25 }] } } }] });
  await click("Display settings");
  expect(send.mock.calls[1]![0]).toMatchObject({ sequence: 2n, events: [{ event: { case: "release", value: true } }] });
  await click("Zoom");
  await act(async () => view("Zoom").onTouchStart!(points([100, 200], [200, 200])));
  await act(async () => view("Zoom").onTouchMove!(points([50, 200], [250, 200])));
  expect(view("Frame").style).toMatchObject({ left: -150, top: 0, width: 600, height: 400 });
  await act(async () => view("Zoom").onTouchEnd!(points([50, 200])));
  await act(async () => view("Zoom").onTouchMove!(points([75, 240])));
  expect(view("Frame").style).toMatchObject({ left: -125, top: 0 });
  await act(async () => view("Frame").onTouchStart!(points([300, 200])));
  expect(send).toHaveBeenCalledTimes(2);
  await click("Zoom in");
  expect(host.textContent).toContain("250%");
  await click("Zoom out");
  await click("Finish zoom");
  await act(async () => view("Frame").onTouchStart!(points([300, 200])));
  expect(send.mock.calls[2]![0]).toMatchObject({ geometryRevision: 2,
    events: [{ event: { case: "touch", value: { touches: [{ phase: "down", x: 0.5, y: 0.5 }] } } }] });
  await act(async () => view("Frame").onTouchEnd!(points([300, 200])));
  state.window = { width: 844, height: 390 };
  await mount();
  expect(view("Frame").style).toMatchObject({ left: 0, top: 100, width: 300, height: 200 });
  expect(open).toHaveBeenCalledTimes(2);
});

it("follows orientation only for explicit control and pauses after a manual turn until re-enabled", async () => {
  const { click, send, mount } = await fixture(false, false, true);
  expect(send).not.toHaveBeenCalled();
  await click("Control screen");
  expect(send.mock.calls[0]![0]).toMatchObject({ leaseId: "lease-2", geometryRevision: 2,
    events: [{ event: { case: "buttonId", value: "orientation-portrait" } }] });
  await mount();
  expect(send).toHaveBeenCalledTimes(1);
  state.window = { width: 844, height: 390 };
  await mount();
  expect(send.mock.calls[1]![0]).toMatchObject({ events: [{ event: { value: "orientation-landscape" } }] });
  await click("Rotate right");
  state.window = { width: 390, height: 844 };
  await mount();
  expect(send).toHaveBeenCalledTimes(3);
  expect(send.mock.calls[2]![0]).toMatchObject({ events: [{ event: { value: "rotate-right" } }] });
  await click("Follow device orientation");
  expect(send.mock.calls[3]![0]).toMatchObject({ events: [{ event: { value: "orientation-portrait" } }] });
  await click("Stop controlling");
  state.window = { width: 844, height: 390 };
  await mount();
  expect(send).toHaveBeenCalledTimes(4);
});
