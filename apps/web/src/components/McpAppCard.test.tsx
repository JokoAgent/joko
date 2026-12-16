// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import { McpAppCardSchema, McpAppOperation, McpAppServiceOperateResponseSchema } from "@joko/contracts";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { AppController } from "../controller.js";
import type { McpAppApi } from "../model.js";
import { translate } from "../i18n.js";
import { AppFrameHeight, recalledHeight, rememberHeight } from "./mcp-app-layout.js";
import { McpAppCard, McpAppTimelineProvider } from "./McpAppCard.js";

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false })));
});
const roots: Array<{ root: Root; element: HTMLElement }> = [];
afterEach(async () => { for (const { root, element } of roots.splice(0)) { await act(async () => root.unmount()); element.remove(); } });
const t = (key: Parameters<typeof translate>[1]) => translate("en", key);
const card = create(McpAppCardSchema, { cardId: "mcp-app:00000000-0000-0000-0000-000000000001", sessionId: "task", title: "Example form", text: "Public answer" });
function mount() { const element = document.body.appendChild(document.createElement("div")), root = createRoot(element); roots.push({ root, element }); return { root, element }; }
function controller(operate: ReturnType<typeof vi.fn>, serverId = "one", guest = false, openSurface?: McpAppApi["openSurface"]): AppController {
  return { state: { connectionState: "connected", activeProfile: { id: "connection", serverId, origin: "https://node.example.test" },
    snapshot: { generation: 1n }, ...(guest ? { sessionAccess: { role: "guest" } } : {}) },
    mcpAppApi: () => ({ operate, openSurface }), openHttpLink: vi.fn(async () => {}) } as unknown as AppController;
}

it("keeps shared-task cards read-only without opening an interactive View", async () => {
  const f = mount(), operate = vi.fn();
  await act(async () => f.root.render(<McpAppTimelineProvider controller={controller(operate, "one", true)}><McpAppCard card={card} locale="en" t={t} /></McpAppTimelineProvider>));
  expect(f.element.textContent).toContain("Public answer");
  expect(f.element.textContent).toContain("read-only");
  expect(f.element.querySelector("iframe")).toBeNull();
  expect(operate).not.toHaveBeenCalled();
});

it("accepts presentation notifications only from its real proxy and retains the same frame across updates", async () => {
  const f = mount();
  const operate = vi.fn(async ({ operation }: { operation: McpAppOperation }) => operation === McpAppOperation.OPEN
    ? create(McpAppServiceOperateResponseSchema, { viewId: "view", proxyUrl: "https://node.example.test/mcp-apps/proxy/opaque", prefersBorder: true })
    : create(McpAppServiceOperateResponseSchema));
  await act(async () => f.root.render(<McpAppTimelineProvider controller={controller(operate)}><McpAppCard card={card} locale="en" t={t} /></McpAppTimelineProvider>));
  const frame = f.element.querySelector("iframe")!;
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  await act(async () => { window.dispatchEvent(new MessageEvent("message", { source: window, data: { method: "ui/notifications/initialized" } })); });
  expect(f.element.textContent).not.toContain("Expand application");
  await act(async () => {
    window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow!, data: { method: "ui/notifications/initialized" } }));
    window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow!, data: { method: "ui/notifications/size-changed", params: { height: 9000 } } }));
  });
  expect(f.element.textContent).not.toContain("Expand application");
  const controls = (enabled: boolean) => window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow!,
    data: { method: "ui/notifications/host-context-changed", params: { "cindy/host-controls": { fullscreenButton: enabled, initialHeight: 420 } } } }));
  await act(async () => { controls(false); });
  expect(f.element.textContent).not.toContain("Expand application");
  await act(async () => { controls(true); });
  expect(f.element.textContent).toContain("Expand application");
  expect((f.element.querySelector(".mcp-app-card__surface") as HTMLElement).style.height).toBe("5000px");
  await act(async () => f.root.render(<McpAppTimelineProvider controller={controller(operate)}><McpAppCard card={card} locale="zh-CN" t={t} /></McpAppTimelineProvider>));
  expect(f.element.querySelector("iframe")).toBe(frame);
  expect(operate.mock.calls.some(([request]) => request.operation === McpAppOperation.CONTEXT)).toBe(true);
});

it("reclaims a late open through its original connection when the visible node changes", async () => {
  const f = mount();
  let finish!: (value: ReturnType<typeof create<typeof McpAppServiceOperateResponseSchema>>) => void;
  const first = vi.fn(({ operation }: { operation: McpAppOperation }) => operation === McpAppOperation.OPEN
    ? new Promise(resolve => { finish = resolve; }) : Promise.resolve(create(McpAppServiceOperateResponseSchema)));
  const second = vi.fn(async (_request: { operation: McpAppOperation; viewId?: string }) => create(McpAppServiceOperateResponseSchema, { viewId: "second", proxyUrl: "https://node.example.test/mcp-apps/proxy/second" }));
  await act(async () => f.root.render(<McpAppTimelineProvider controller={controller(first, "one")}><McpAppCard card={card} locale="en" t={t} /></McpAppTimelineProvider>));
  await act(async () => f.root.render(<McpAppTimelineProvider controller={controller(second, "two")}><McpAppCard card={card} locale="en" t={t} /></McpAppTimelineProvider>));
  await act(async () => finish(create(McpAppServiceOperateResponseSchema, { viewId: "first", proxyUrl: "https://old.example.test/mcp-apps/proxy/first" })));
  expect(first.mock.calls.some(([request]) => request.operation === McpAppOperation.TEARDOWN && (request as { viewId?: string }).viewId === "first")).toBe(true);
  expect(second.mock.calls.some(([request]) => (request as { viewId?: string })?.viewId === "first")).toBe(false);
  expect(f.element.querySelector("iframe")?.getAttribute("src")).toContain("/second");
});

it("keeps the private browser bridge alive for the original bounded teardown", async () => {
  const f = mount();
  let finish!: (value: ReturnType<typeof create<typeof McpAppServiceOperateResponseSchema>>) => void;
  let browserSignal!: AbortSignal;
  const invoke = vi.fn(async () => new Promise<unknown>(() => {}));
  const openSurface = vi.fn(async (_url: string, signal: AbortSignal) => {
    browserSignal = signal;
    return { html: "<p>private App</p>", policy: "default-src 'none'", invoke };
  });
  const operate = vi.fn(({ operation }: { operation: McpAppOperation }) => operation === McpAppOperation.OPEN
    ? Promise.resolve(create(McpAppServiceOperateResponseSchema, { viewId: "private-view", proxyUrl: `https://node.example.test/mcp-apps/proxy/${"a".repeat(64)}` }))
    : operation === McpAppOperation.TEARDOWN ? new Promise(resolve => { finish = resolve; })
      : Promise.resolve(create(McpAppServiceOperateResponseSchema)));
  await act(async () => f.root.render(<McpAppTimelineProvider controller={controller(operate, "one", false, openSurface)}><McpAppCard card={card} locale="en" t={t} /></McpAppTimelineProvider>));
  expect(openSurface).toHaveBeenCalledOnce();
  expect(f.element.querySelector("iframe")?.getAttribute("sandbox")).toBe("allow-scripts");
  await act(async () => f.root.render(null));
  expect(operate.mock.calls.some(([request]) => request.operation === McpAppOperation.TEARDOWN)).toBe(true);
  expect(browserSignal.aborted).toBe(false);
  await act(async () => finish(create(McpAppServiceOperateResponseSchema)));
  expect(browserSignal.aborted).toBe(true);
});

it("bounds alternating resize loops and remembers at most 100 compatible card widths", () => {
  const size = new AppFrameHeight();
  for (let i = 0; i < 8; i++) size.measure(360, i % 2 ? 300 : 350, i * 10);
  expect(size.measure(360, 460)).toBe(350);
  expect(size.measure(361, 460)).toBe(460);
  for (let i = 0; i < 101; i++) rememberHeight("owner-" + i, 361, 200 + i);
  expect(recalledHeight("owner-0", 361)).toBeUndefined();
  expect(recalledHeight("owner-1", 361)).toBe(201);
  expect(recalledHeight("owner-1", 378)).toBeUndefined();
  expect(recalledHeight("owner-1", 377)).toBe(201);
});

it("retains two local frames for five seconds and resumes the original view without reopening", async () => {
  vi.useFakeTimers();
  const observers: ((shown: boolean) => void)[] = [];
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
      observers.push(shown => callback([{ isIntersecting: shown }]));
    }
    observe() {}
    disconnect() {}
  });
  const f = mount();
  try {
    const operate = vi.fn(async (request: { operation: McpAppOperation; viewId?: string; cardId?: string }) =>
      create(McpAppServiceOperateResponseSchema, { viewId: request.cardId, proxyUrl: "https://node.example.test/mcp-apps/proxy/opaque" }));
    const local = controller(operate);
    Object.assign(local.state.activeProfile!, { managedLocal: true });
    const cards = ["first", "second", "third"].map(cardId => create(McpAppCardSchema, { cardId, sessionId: card.sessionId }));
    await act(async () => f.root.render(<McpAppTimelineProvider controller={local}>
      {cards.map(item => <McpAppCard key={item.cardId} card={item} locale="en" t={t} />)}
    </McpAppTimelineProvider>));
    await act(async () => { observers.forEach(show => show(true)); });
    const frames = f.element.querySelectorAll("iframe");
    expect(frames).toHaveLength(3);
    const used = (operation: McpAppOperation) => operate.mock.calls.filter(([r]) => r.operation === operation).map(([r]) => r.viewId);
    for (const show of observers) await act(async () => { show(false); });
    expect(used(McpAppOperation.SUSPEND)).toEqual(["first", "second", "third"]);
    expect(used(McpAppOperation.TEARDOWN)).toEqual(["first"]);
    await act(async () => { vi.advanceTimersByTime(4999); observers[1]!(true); });
    expect(used(McpAppOperation.RESUME)).toEqual(["second"]);
    await act(async () => { vi.advanceTimersByTime(1); });
    expect(used(McpAppOperation.TEARDOWN)).toEqual(["first", "third"]);
    expect(f.element.querySelector("iframe")).toBe(frames[1]);
    expect(used(McpAppOperation.OPEN)).toHaveLength(3);
  } finally {
    await act(async () => f.root.render(null));
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
