// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { ExtensionLiveScreenLeaseSchema, ExtensionLiveScreenSchema, WatchExtensionLiveScreenResponseSchema,
  type OpenExtensionLiveScreenRequestSchema, type SendExtensionLiveScreenInputRequestSchema } from "@joko/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MobileExtensionLiveScreen } from "./MobileExtensionLiveScreen";
import type { MobileTaskLiveScreenSource } from "./mobile-extension-live-screens";
import type { MobileInteractionSheetColors } from "./MobileInteractionSheet";

type Notification = (status: string, leaseId?: string) => void;
const state = vi.hoisted(() => ({ listeners: new Set<(value: string) => void>(), app: "active", native: true,
  notify: undefined as Notification | undefined }));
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
  const View = ({ children }: { children?: ReactNode }) => h("div", {}, children);
  return {
    View, Text: View, Modal: View, ActivityIndicator: View, TextInput: View,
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
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("section"); document.body.appendChild(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); vi.useRealTimers(); });

async function fixture(legacy = false, remembered = false) {
  const screen = create(ExtensionLiveScreenSchema, { extensionId: "phone-view", extensionRevision: { value: 3n }, name: "Phone",
    screenId: "phone", extensionName: "Device", platform: "android" });
  const order: string[] = [];
  let number = 0;
  const open = vi.fn(async (value: MessageInitShape<typeof OpenExtensionLiveScreenRequestSchema>) => {
    const leaseId = "lease-" + ++number;
    order.push("open " + leaseId);
    return { lease: create(ExtensionLiveScreenLeaseSchema, { leaseId, sessionId: value.sessionId, screen, width: 100, height: 150,
      keyboard: true, control: value.control, ...(!legacy && value.video ? { video: value.video } : {}) }) };
  });
  const close = vi.fn(async ({ leaseId }: { leaseId: string }) => { order.push("close " + leaseId); return { closed: true }; });
  const send = vi.fn(async (value: MessageInitShape<typeof SendExtensionLiveScreenInputRequestSchema>) => ({ sequence: value.sequence }));
  async function* watch(_request: unknown, { signal }: { signal: AbortSignal }) {
    yield create(WatchExtensionLiveScreenResponseSchema, { frame: Uint8Array.of(1, 2, 3), mediaType: "image/png",
      width: 100, height: 150, geometryRevision: legacy ? 0 : 1 });
    yield create(WatchExtensionLiveScreenResponseSchema, { frame: Uint8Array.of(3, 2, 1), mediaType: "image/jpeg",
      width: 150, height: 100, geometryRevision: legacy ? 0 : 2 });
    if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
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
  return { order, open, close, send, click, mount, application, canContinuePresentation, onPresentationChange, onClose, preferences };
}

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
