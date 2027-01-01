// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import { McpAppCardSchema, McpAppOperation, McpAppServiceOperateResponseSchema, McpInitializeIssue_Category as Category } from "@joko/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppController } from "../controller.js";
import type { McpAppApi } from "../model.js";
import { translate } from "../i18n.js";
import { AppFrameHeight, keepOffscreen, recalledHeight, rememberHeight, reserveAppFrame } from "./mcp-app-layout.js";
import { TaskSettingsLinkProvider } from "./TaskSettingsLink.js";
import { McpAppCard, McpAppTimelineProvider } from "./McpAppCard.js";

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false })));
});
const roots: Array<{ root: Root; element: HTMLElement }> = [];
afterEach(async () => { for (const { root, element } of roots.splice(0)) { await act(async () => root.unmount()); element.remove(); } vi.unstubAllGlobals(); });
const t = (key: Parameters<typeof translate>[1]) => translate("en", key);
const card = create(McpAppCardSchema, { cardId: "mcp-app:00000000-0000-0000-0000-000000000001", sessionId: "task", title: "Example form", text: "Public answer" });
function mount() { const element = document.body.appendChild(document.createElement("div")), root = createRoot(element); roots.push({ root, element }); return { root, element }; }
function controller(operate: ReturnType<typeof vi.fn>, serverId = "one", guest = false, openSurface?: McpAppApi["openSurface"]): AppController {
  return { state: { connectionState: "connected", activeProfile: { id: "connection", serverId, origin: "https://node.example.test" },
    snapshot: { generation: 1n }, ...(guest ? { sessionAccess: { role: "guest" } } : {}) },
    mcpAppApi: () => ({ operate, openSurface }), openHttpLink: vi.fn(async () => {}) } as unknown as AppController;
}

it.each([
  [Category.UNAUTHORIZED, "mcpApps.unauthorized"], [Category.BEARER_CHALLENGE, "mcpApps.bearerChallenge"],
  [Category.HTTP_CLIENT, "mcpApps.httpClientError"], [Category.HTTP_REDIRECT, "mcpApps.httpClientError"],
  [Category.NETWORK, "mcpApps.networkError"], [Category.HTTP_SERVER, "mcpApps.httpServerError"]
] as const)("shows only a classified initialization failure and retires it on retry (%s)", async (category, key) => {
  const f = mount();
  const operate = vi.fn().mockResolvedValueOnce(create(McpAppServiceOperateResponseSchema, { initializeIssue: { category } }))
    .mockResolvedValue(create(McpAppServiceOperateResponseSchema, { viewId: "view", proxyUrl: "https://node.example.test/mcp-apps/proxy/opaque" }));
  await act(async () => f.root.render(<McpAppTimelineProvider controller={controller(operate)}><McpAppCard card={card} locale="en" t={t} /></McpAppTimelineProvider>));
  expect(f.element.querySelector("[role=alert]")?.textContent).toBe(t(key));
  expect(f.element.querySelector("iframe")).toBeNull();
  expect(f.element.textContent).toContain("Public answer");
  await act(async () => f.element.querySelector<HTMLButtonElement>("button")!.click());
  expect(f.element.querySelector("[role=alert]")).toBeNull();
  expect(f.element.querySelector("iframe")).not.toBeNull();
  expect(operate.mock.calls.filter(([request]) => request.operation === McpAppOperation.OPEN)).toHaveLength(2);
});

it("shows public content and a local-only explanation without opening a remote application", async () => {
  const f = mount(), operate = vi.fn();
  const local = create(McpAppCardSchema, { ...card, localOnly: true });
  const remote = controller(operate);
  await act(async () => f.root.render(<McpAppTimelineProvider controller={remote}>
    <McpAppCard card={local} locale="en" t={t} />
  </McpAppTimelineProvider>));
  expect(operate).not.toHaveBeenCalled();
  expect(f.element.textContent).toContain("Public answer");
  expect(f.element.textContent).toContain("computer where the plugin is installed");
  expect(f.element.querySelector("iframe,button")).toBeNull();
  const home = { ...remote, state: { ...remote.state, activeProfile: { ...remote.state.activeProfile!, managedLocal: true } } };
  operate.mockResolvedValue(create(McpAppServiceOperateResponseSchema, { viewId: "home", proxyUrl: "https://node.example.test/mcp-apps/proxy/opaque" }));
  await act(async () => f.root.render(<McpAppTimelineProvider controller={home as AppController}>
    <McpAppCard card={local} locale="en" t={t} />
  </McpAppTimelineProvider>));
  expect(operate.mock.calls.filter(([request]) => request.operation === McpAppOperation.OPEN)).toHaveLength(1);
});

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

it("routes granted App links through the original task's settings, room and paired machine owners only", async () => {
  const f = mount();
  const group = "joko://partner-group/network%3Ajoin%3Aroom?server=one&message=reply&sequence=17&thread=root";
  const urls = ["joko://task/other?message=reply&event=sent&server=two", "joko://settings-link/providers?device=one", group,
    group.replace("server=one", "server=two"), "joko://task/other?profile=forged", "joko://task/other?server=unknown",
    "joko://settings-link/providers?device=two", "joko://pair/credentials", "https://example.test/"];
  const invoke = vi.fn(async (request: { op: string; after?: number; linkId?: string; url?: string }) => {
    if (request.op === "poll") return request.after === 0 ? urls.map((url, i) => ({ seq: i + 1, openLink: { id: String(i), url } }))
      : new Promise<never>(() => {});
    if (request.op === "open-link") return { validForMs: 3000, url: request.url };
    return {};
  });
  const surface = async () => ({ html: "<p>Form</p>", policy: "default-src 'none'", invoke });
  const operate = vi.fn().mockResolvedValue(create(McpAppServiceOperateResponseSchema, {
    viewId: "view", proxyUrl: "https://node.example.test/mcp-apps/proxy/" + "a".repeat(64)
  }));
  const base = controller(operate, "one", false, surface);
  const session = { id: "task", generation: 1n };
  const app = { ...base, state: { ...base.state, ready: true, connectionGeneration: 5, navigationRevision: 7,
    profiles: [base.state.activeProfile, { id: "paired", serverId: "two" }], route: { kind: "session", sessionId: session.id },
    snapshot: { generation: 1n, sessions: [session] } }, navigate: vi.fn(), openNetworkMessageLink: vi.fn(), openMachineSession: vi.fn()
  } as unknown as AppController;
  await act(async () => f.root.render(<TaskSettingsLinkProvider controller={app} session={session} blocked={false}>
    <McpAppTimelineProvider controller={app}><McpAppCard card={card} locale="en" t={t} /></McpAppTimelineProvider>
  </TaskSettingsLinkProvider>));
  await vi.waitFor(() => expect(invoke.mock.calls.filter(([r]) => r.op === "link-result").map(([r]) => r))
    .toEqual(urls.map((_, i) => ({ op: "link-result", linkId: String(i), success: [0, 1, 2, 8].includes(i) }))));
  expect(app.openMachineSession).toHaveBeenCalledExactlyOnceWith("paired", "other", {
    serverId: "two", messageId: "reply", messageEventId: "sent", isCurrent: expect.any(Function)
  });
  expect(app.navigate).toHaveBeenCalledExactlyOnceWith({ kind: "settings" }, { exactHash: "#/settings/providers", isCurrent: expect.any(Function) });
  expect(app.openNetworkMessageLink).toHaveBeenCalledExactlyOnceWith(group, false);
  expect(app.openHttpLink).toHaveBeenCalledExactlyOnceWith("https://example.test/");
  const guard = vi.mocked(app.openMachineSession).mock.calls[0]![2]!.isCurrent!;
  expect(guard()).toBe(true);
  await act(async () => f.root.render(null));
  expect(guard()).toBe(false);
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

it("retains only initialized local plugin cards, preferring recent interaction and expiring the original hidden deadline", async () => {
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  vi.useFakeTimers();
  const f = mount();
  try {
    const operate = vi.fn(async (request: { operation: McpAppOperation; viewId?: string; cardId?: string; windowHidden?: boolean }) =>
      create(McpAppServiceOperateResponseSchema, { viewId: request.cardId, backgroundRetention: request.cardId !== "server",
        proxyUrl: "https://node.example.test/mcp-apps/proxy/opaque" }));
    const local = controller(operate);
    Object.assign(local.state.activeProfile!, { managedLocal: true });
    const cards = ["recent", "older", "third", "server", "loading"].map(cardId => create(McpAppCardSchema, { cardId, sessionId: card.sessionId }));
    await act(async () => f.root.render(<McpAppTimelineProvider controller={local}>
      {cards.map(item => <McpAppCard key={item.cardId} card={item} locale="en" t={t} />)}
    </McpAppTimelineProvider>));
    const frames = Array.from(f.element.querySelectorAll("iframe"));
    expect(frames).toHaveLength(5);
    await act(async () => {
      for (const frame of frames.slice(0, -1)) window.dispatchEvent(new MessageEvent("message", {
        source: frame.contentWindow!, data: { method: "ui/notifications/initialized" }
      }));
      frames[0]!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    const toggle = async (value: boolean) => act(async () => {
      hidden.mockReturnValue(value);
      document.dispatchEvent(new Event("visibilitychange"));
    });
    const requests = (operation: McpAppOperation) => operate.mock.calls.map(([r]) => r).filter(r => r.operation === operation);
    await toggle(true);
    expect(requests(McpAppOperation.SUSPEND).map(r => [r.viewId, r.windowHidden])).toEqual([["recent", true], ["third", true]]);
    expect(requests(McpAppOperation.TEARDOWN).map(r => r.viewId).sort()).toEqual(["loading", "older", "server"]);
    await act(async () => { vi.advanceTimersByTime(29_999); });
    await toggle(false);
    expect(requests(McpAppOperation.RESUME).map(r => r.viewId)).toEqual(["recent", "third"]);
    expect(f.element.querySelectorAll("iframe")[0]).toBe(frames[0]);
    expect(f.element.querySelectorAll("iframe")[2]).toBe(frames[2]);
    expect(requests(McpAppOperation.OPEN)).toHaveLength(8);
    await toggle(true);
    await act(async () => { vi.advanceTimersByTime(20_000); });
    await toggle(true);
    await act(async () => { vi.advanceTimersByTime(9_999); });
    expect(f.element.querySelectorAll("iframe")).toHaveLength(2);
    await act(async () => { vi.advanceTimersByTime(1); });
    expect(f.element.querySelectorAll("iframe")).toHaveLength(0);
    await toggle(false);
    expect(requests(McpAppOperation.OPEN)).toHaveLength(13);
    expect(f.element.querySelectorAll("iframe")[0]).not.toBe(frames[0]);
  } finally {
    await act(async () => f.root.render(null));
    vi.useRealTimers();
    hidden.mockRestore();
  }
});

it("waits for the original retained slot at the window limit without retiring an active or unrelated view", async () => {
  const peers = Array.from({ length: 16 }, () => {
    const element = document.createElement("div");
    return { element, slot: reserveAppFrame(element, "window") };
  });
  const unrelated = document.createElement("div"), other = reserveAppFrame(unrelated, "other");
  const expired = vi.fn(), unrelatedExpired = vi.fn();
  const held = keepOffscreen(unrelated, false, 0, unrelatedExpired)!;
  keepOffscreen(peers[5]!.element, false, 123, expired);
  const next = reserveAppFrame(document.createElement("div"), "window");
  try {
    expect(expired).toHaveBeenCalledOnce();
    expect(unrelatedExpired).not.toHaveBeenCalled();
    const admitted = vi.fn();
    void next.ready!.then(admitted);
    await Promise.resolve();
    expect(admitted).not.toHaveBeenCalled();
    peers[5]!.slot.release();
    await next.ready;
    expect(admitted).toHaveBeenCalledOnce();
  } finally {
    held.expire();
    for (const { slot } of peers) slot.release();
    next.release(); other.release();
  }
});
