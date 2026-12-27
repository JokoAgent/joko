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

const state = vi.hoisted(() => ({ listeners: new Set<(value: string) => void>() }));
vi.mock("react-native", async () => {
  const { createElement: h } = await import("react");
  const View = ({ children }: { children?: ReactNode }) => h("div", {}, children);
  return {
    View, Text: View, Modal: View, ActivityIndicator: View, TextInput: View,
    Image: ({ source }: { source: { uri: string } }) => h("img", { src: source.uri }),
    Pressable: ({ children, disabled, onPress }: { children?: ReactNode; disabled?: boolean; onPress?: () => void }) =>
      h("button", { disabled, onClick: onPress }, children),
    StyleSheet: { create: <T,>(input: T) => input, hairlineWidth: 1 },
    AppState: { addEventListener(_type: string, handler: (value: string) => void) {
      state.listeners.add(handler); return { remove() { state.listeners.delete(handler); } };
    } }
  };
});
vi.mock("react-native-safe-area-context", async () => ({ SafeAreaView: (await import("react-native")).View }));

let root: Root, host: HTMLElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("section"); document.body.appendChild(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

async function fixture(legacy = false) {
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
  const source: MobileTaskLiveScreenSource = {
    ownerKey: "original", sessionId: "task", generation: 7n, assertCurrent() {},
    api: { openExtensionLiveScreen: open, closeExtensionLiveScreen: close, watchExtensionLiveScreen: watch,
      sendExtensionLiveScreenInput: send } as unknown as MobileTaskLiveScreenSource["api"]
  };
  const mount = async (locale: "en" | "zh-CN" = "en") => act(async () => root.render(<MobileExtensionLiveScreen
    screen={screen} locale={locale} source={source} colors={{} as MobileInteractionSheetColors} onClose={() => {}} />));
  const click = async (name: string) => {
    const button = Array.from(host.querySelectorAll("button")).find(node => node.textContent === name);
    if (!button || button.disabled) throw new Error("Missing screen control " + name);
    await act(async () => button.click());
  };
  await mount();
  return { order, open, close, send, click, mount };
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
