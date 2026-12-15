// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mobileExpandedBlockStore } from "./mobile-expanded-block-memory";
import type { MobileSupportedLocale } from "./mobile-locale-preference";

const native = vi.hoisted(() => ({ state: "active", listeners: new Set<(state: string) => void>() }));
vi.mock("react-native", () => {
  const flatten = (style: unknown): Record<string, unknown> => Array.isArray(style) ? Object.assign({}, ...style.map(flatten))
    : style && typeof style === "object" ? style as Record<string, unknown> : {};
  const box = ({ children, style, selectable }: { children?: ReactNode; style?: unknown; selectable?: boolean }) =>
    createElement("div", { style: flatten(style), "data-selectable": selectable }, children);
  return { View: box, Text: box, ActivityIndicator: () => createElement("span", { role: "progressbar" }),
    Pressable: ({ children, onPress, accessibilityLabel, accessibilityState, disabled, style }: {
      children?: ReactNode; onPress?: () => void; accessibilityLabel?: string; accessibilityState?: { expanded?: boolean }; disabled?: boolean; style?: unknown;
    }) => createElement("button", { onClick: onPress, "aria-label": accessibilityLabel, "aria-expanded": accessibilityState?.expanded, disabled, style: flatten(style) }, children),
    StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
    AppState: { get currentState() { return native.state; }, addEventListener: (_event: string, listener: (state: string) => void) => {
      native.listeners.add(listener); return { remove: () => native.listeners.delete(listener) };
    } }
  };
});
import { MobileCollaborationMessageCard, type MobileCollaborationMessageCardProps } from "./MobileCollaborationMessageCard";
import { create } from "@bufbuild/protobuf";
import { ReplyAccessBlockReason, WorkerDispatchReceiptSchema, type WorkerDispatchApi } from "@joko/contracts";
import { MobileWorkerDispatchFooter } from "./MobileWorkerDispatchFooter";

const colors = { background: "#fff", surface: "#fafafa", ink: "#111", muted: "#666", border: "#ccc", accent: "#ff9800", negative: "#b00", brandBackground: "#fff4df" };
const dispatch = { variant: "dispatch" as const, action: "create" as const, label: "Developer", body: "Implement the task\nKeep the evidence", state: "running" as const };
let host: HTMLDivElement, root: Root;
it("opens local dispatch shortcuts without releasing a Worker and never routes a paired ID locally", async () => {
  const rows = [create(WorkerDispatchReceiptSchema, { workerId: "local", label: "Writer", workerSessionId: "session" }),
    create(WorkerDispatchReceiptSchema, { workerId: "remote", label: "Reviewer", workerSessionId: "session", deviceId: "other" })];
  const api: WorkerDispatchApi = { ownerKey: "lead", dispatches: async () => rows,
    resolveDispatch: async row => row.deviceId ? { deviceName: "Studio", role: "review", reachable: true } : { sessionId: row.workerSessionId } };
  const onOpen = vi.fn();
  await act(async () => root.render(createElement(MobileWorkerDispatchFooter, { api, rows, colors, zh: true, disabled: false, onOpen })));
  expect(host.textContent).toContain("已交给");
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Reviewer"]')!.click());
  expect(host.textContent).toContain("Studio");
  expect(onOpen).not.toHaveBeenCalled();
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Writer"]')!.click());
  expect(onOpen).toHaveBeenCalledWith("session");
});
it("projects inbound reply access block notices on paired mobile dispatch receipts", async () => {
  const rows = [
    create(WorkerDispatchReceiptSchema, { workerId: "r1", label: "Builder", workerSessionId: "s1", deviceId: "dev-a", replyAccessBlock: ReplyAccessBlockReason.REMOTE_CONTROL, delivered: true }),
    create(WorkerDispatchReceiptSchema, { workerId: "r2", label: "Tester", workerSessionId: "s2", deviceId: "dev-b", replyAccessBlock: ReplyAccessBlockReason.REMOTE_CONTROL, delivered: true })
  ];
  const api: WorkerDispatchApi = { ownerKey: "lead-mobile", dispatches: async () => rows, resolveDispatch: async () => ({ deviceName: "Studio", role: "build", reachable: true }) };
  await act(async () => root.render(createElement(MobileWorkerDispatchFooter, { api, rows, colors, zh: false, disabled: false, onOpen: vi.fn() })));
  expect(host.textContent).toContain("Message sent, but this computer doesn't allow control from paired devices");
});
it("jumps across devices through trusted paired mapping on mobile and falls back to read-only status on failure", async () => {
  const rows = [create(WorkerDispatchReceiptSchema, { workerId: "remote", label: "Reviewer", workerSessionId: "remote-session", deviceId: "dev-studio" })];
  let failJump = false;
  const openPaired = vi.fn(async () => { if (failJump) throw new Error("Unreachable"); });
  const onOpen = vi.fn();
  const api: WorkerDispatchApi = {
    ownerKey: "lead-mobile-jump",
    dispatches: async () => rows,
    resolveDispatch: async row => ({
      deviceName: "Studio",
      role: "review",
      reachable: true,
      jump: { profileId: "prof-studio", serverId: "srv-studio", sessionId: row.workerSessionId },
    }),
    openPaired,
  };
  await act(async () => root.render(createElement(MobileWorkerDispatchFooter, { api, rows, colors, zh: false, disabled: false, onOpen })));
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Reviewer"]')!.click());
  expect(openPaired).toHaveBeenCalledWith({ profileId: "prof-studio", serverId: "srv-studio", sessionId: "remote-session" }, expect.any(AbortSignal));
  expect(onOpen).not.toHaveBeenCalled();

  failJump = true;
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Reviewer"]')!.click());
  expect(host.textContent).toContain("Reviewer · review · Studio · Online");
  expect(onOpen).not.toHaveBeenCalled();
});
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); native.state = "active";
  host = document.body.appendChild(document.createElement("div")); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); native.listeners.clear(); mobileExpandedBlockStore.reset(); Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT"); });
function render(patch: Partial<MobileCollaborationMessageCardProps> = {}, key = "card"): void {
  act(() => root.render(createElement(MobileCollaborationMessageCard, { message: dispatch, ownerKey: "original", blockKey: "dispatch", colors, locale: "en",
    enabled: true, canOpen: true, ...patch, key })));
}
function button(label: string): HTMLButtonElement {
  const element = host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`); expect(element).not.toBeNull(); return element!;
}
function press(label: string): void { act(() => button(label).click()); }

it("keeps collaboration bodies folded by default, selectable when expanded and remembered only within their owner", () => {
  render(); expect(host.textContent).not.toContain(dispatch.body); expect(host.querySelector('[role="progressbar"]')).not.toBeNull();
  const card = host.firstElementChild as HTMLElement;
  expect([card.style.borderWidth, card.style.borderRadius, card.style.borderColor]).toEqual(["1px", "2px", "rgb(204, 204, 204)"]);
  expect(button("Expand Assign work to Developer").style.minHeight).toBe("44px");
  press("Expand Assign work to Developer"); expect(host.textContent).toContain(dispatch.body); expect(host.querySelector('[data-selectable="true"]')).not.toBeNull();
  render({ message: { ...dispatch, state: "succeeded" } }, "remount"); expect(button("Collapse Assign work to Developer")).not.toBeNull();
  expect(host.textContent).toContain("Completed"); expect(host.querySelector('[role="progressbar"]')).toBeNull();
  render({ ownerKey: "other" }); expect(button("Expand Assign work to Developer").getAttribute("aria-expanded")).toBe("false");
  render({ message: { ...dispatch, body: "", state: "failed", error: "Worker could not start" } });
  expect(host.querySelector("button")).toBeNull(); expect(host.textContent).toContain("Failed"); expect(host.textContent).toContain("Worker could not start");
});

it.each(["en", "zh-CN", "zh-TW", "ja", "ko"] as MobileSupportedLocale[])("localizes report and batch headings in %s without altering user text", locale => {
  render({ locale, message: { ...dispatch, action: "batch", count: 2, label: "" } });
  const toggle = host.querySelector("button")!; expect(toggle.getAttribute("aria-label")).not.toContain("{count}");
  act(() => toggle.click()); expect(host.textContent).toContain(dispatch.body);
  render({ locale, message: { variant: "report", action: "report", label: "Reviewer", body: "Evidence from worker" } }, "report");
  expect(host.querySelector("button")?.getAttribute("aria-label")).not.toContain("{name}");
});

it("keeps report navigation single-flight, shows a retryable failure and retires requests in background", async () => {
  const origin = { $typeName: "joko.v1.CollaborationReportOrigin" as const, goalId: "goal", workerId: "worker", leadSessionId: "lead", workerSessionId: "worker-task", workerLabel: "Reviewer", body: "Evidence" };
  let reject: (error: Error) => void = () => {}, request: AbortSignal | undefined;
  const onOpen = vi.fn((_origin, signal: AbortSignal) => { request = signal; return new Promise<void>((_resolve, fail) => { reject = fail; }); });
  const message = { variant: "report" as const, action: "report" as const, label: "Reviewer", body: "Evidence", origin };
  render({ message, onOpen }); press("From worker Reviewer"); press("From worker Reviewer"); expect(onOpen).toHaveBeenCalledOnce();
  await act(async () => reject(new Error("Unavailable"))); expect(host.textContent).toContain("Could not open the reporting task");
  press("From worker Reviewer"); expect(onOpen).toHaveBeenCalledTimes(2);
  act(() => { native.state = "background"; for (const listener of native.listeners) listener("background"); }); expect(request?.aborted).toBe(true);
  await act(async () => reject(new Error("Late failure"))); expect(host.textContent).not.toContain("Could not open the reporting task");
  expect(button("From worker Reviewer").disabled).toBe(true);
});
