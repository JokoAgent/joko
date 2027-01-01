// @vitest-environment jsdom
import { act, Activity } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { EXTENSION_LIVE_SCREEN_PERMISSION, ExtensionLiveScreenSchema } from "@joko/contracts";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AppController } from "../controller.js";
import { DEFAULT_UI_PREFERENCES } from "../local-state.js";
import { translate } from "../i18n.js";
import { emptySnapshot, type AppSnapshot, type ExtensionCatalogEntryView, type ExtensionMainViewSurfaceView, type ExtensionTaskViewOpenView, type SessionView, type TerminalView, type TerminalPaletteView } from "../model.js";
import { InspectorWorkspace } from "./InspectorWorkspace.js";
import { InspectorDock, InspectorTabContribution } from "./inspector-layout-context.js";
import { TaskLiveScreens } from "./TaskLiveScreens.js";
import type { TaskScreenAccess } from "../extension-live-screen.js";
import { inspectorExtensionIdentity, inspectorLayoutOwner, openInspectorExtension, readInspectorLayout } from "./inspector-layout.js";
import type { Translator } from "./types.js";
import { resetClientLayout } from "../client-layout-reset.js";

const terminalPanels = vi.fn<(id: string, onState: (value: TerminalView) => void) => void>();
vi.mock("./InteractiveTerminalPanel.js", () => ({ InteractiveTerminalPanel: ({ terminalId, onState }: { terminalId: string; onState: (value: TerminalView) => void }) => {
  terminalPanels(terminalId, onState);
  return <input aria-label={`buffer-${terminalId}`} defaultValue="initial" />;
} }));
vi.mock("../terminal-appearance.js", () => ({ readTerminalAppearance: () => ({ palette: { ansiRgb: Array(16).fill(0), foregroundRgb: 1, backgroundRgb: 0, cursorRgb: 1 }, theme: {} }) }));
const roots: Root[] = [];
const t: Translator = (key, values) => translate("en", key, values);
beforeAll(() => { (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  terminalPanels.mockClear();
  document.body.replaceChildren(); window.localStorage.clear(); Reflect.deleteProperty(window, "jokoDesktop"); vi.restoreAllMocks();
});

describe("Inspector workspace production integration", () => {
  it("publishes the live portal after layout effects restart and retires it when the task changes", async () => {
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    roots.push(root);
    const dock = new InspectorDock();
    const published: HTMLElement[] = [];
    dock.onTabAdded = tab => published.push(tab.node);
    const render = (owner: string, hidden = false) => act(async () => root.render(<Activity mode={hidden ? "hidden" : "visible"}>
      <InspectorTabContribution dock={dock} owner={owner} sessionId={owner}
        tabs={[{ key: "files", kind: "files", label: "Files", sessionId: owner, onActivate: vi.fn(), onClose: vi.fn() }]}
        render={() => <input defaultValue={owner} />} />
    </Activity>));
    await render("one");
    const first = dock.tabs.get("files")!.node;
    expect(first?.querySelector("input")?.value).toBe("one");
    document.body.append(first);
    first.querySelector("input")!.value = "unsaved";
    await render("one", true);
    expect(dock.tabs.size).toBe(0);
    await render("one");
    expect(dock.tabs.get("files")?.node).toBe(first);
    expect(first.querySelector("input")?.value).toBe("unsaved");
    await render("two");
    expect(first.isConnected).toBe(false);
    expect(dock.sessionOwners.has("one")).toBe(false);
    expect(dock.tabs.get("files")?.node.querySelector("input")?.value).toBe("two");
    expect(dock.sessionOwners.get("two")).toBe("two");
    expect(published).toEqual([first, first, dock.tabs.get("files")!.node]);
  });

  it("requests main window width on right dock mount and restores it on collapse, not on a task switch", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return new DOMRect(0, 0, this.dataset.edge === "right" ? 331.25 : 250, 600);
    });
    const h = await fixture([], ["layout.inspectorWidth"]);
    expect(h.setInspectorWidth.mock.calls).toEqual([[332]]);
    await h.render("two");
    expect(h.setInspectorWidth.mock.calls).toEqual([[332]]);
    await h.render("two", false);
    expect(h.setInspectorWidth.mock.calls).toEqual([[332], [0]]);
    await h.render("two");
    expect(h.setInspectorWidth.mock.calls).toEqual([[332], [0], [332]]);
  });

  it("remembers right dock and main window width separately for tasks, partners and group pages", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return new DOMRect(0, 0, this.dataset.edge === "right" ? 320 : 250, 600);
    });
    const extension = samplePlugin();
    const h = await fixture([], ["layout.inspectorWidth", "layout.inspectorWidthScope"], [extension]);
    await act(async () => openInspectorExtension(extension.id, "sidebar", h.owner));
    const key = async (value: string) => {
      await act(async () => { h.host.querySelector(".inspector-dock-resize")!.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true })); });
    };
    const width = () => h.host.style.getPropertyValue("--joko-dock-right-size");
    await key("ArrowRight");
    expect(width()).toBe("336px");
    await h.render("two", true, "partner");
    expect(width()).not.toBe("336px");
    await key("ArrowLeft");
    expect(width()).toBe("304px");
    const grip = h.host.querySelector(".inspector-dock-resize")!;
    await act(async () => { grip.dispatchEvent(new MouseEvent("pointerdown", { clientX: 440, bubbles: true })); });
    await h.render("one", false, "group");
    await act(async () => {
      document.dispatchEvent(new MouseEvent("pointermove", { clientX: 390 }));
      document.dispatchEvent(new MouseEvent("pointerup"));
    });
    expect(width()).not.toBe("370px");
    await act(async () => {
      grip.dispatchEvent(new MouseEvent("pointerdown", { clientX: 440, bubbles: true }));
      document.dispatchEvent(new MouseEvent("pointermove", { clientX: 400 }));
      document.dispatchEvent(new MouseEvent("pointerup"));
    });
    expect(width()).toBe("360px");
    await h.render("one");
    expect(width()).toBe("336px");
    await h.render("two", true, "partner");
    expect(width()).toBe("304px");
    expect(h.setInspectorWidth.mock.calls).toEqual([[320], [320, "partner"], [320, "group"], [320], [320, "partner"]]);
    expect(readInspectorLayout(h.owner).sizes).toEqual({ right: 336, rightPartner: 304, rightGroup: 360 });
    await act(async () => { await resetClientLayout("node"); });
    expect(readInspectorLayout(h.owner).sizes).toBeUndefined();
    expect(readInspectorLayout(h.owner).plugins[inspectorExtensionIdentity(extension)]?.open).toBe(true);
  });

  it("never requests main window width for a left dock", async () => {
    window.localStorage.setItem("joko.session.inspectorSide", "left");
    const h = await fixture([], ["layout.inspectorWidth"]);
    expect(h.host.querySelector('[data-edge="left"]')).not.toBeNull();
    expect(h.setInspectorWidth).not.toHaveBeenCalled();
  });

  it("keeps the compact right Inspector overlay inside the existing native window", async () => {
    const styles = document.createElement("style");
    styles.textContent = '.inspector-dock-group[data-edge="right"] { position: fixed; }';
    document.body.append(styles);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(54, 48, 306, 612));
    const h = await fixture([], ["layout.inspectorWidth"]);
    expect(h.host.querySelector('.inspector-dock-group[data-edge="right"]')).not.toBeNull();
    expect(h.setInspectorWidth).not.toHaveBeenCalled();
    await h.render("one", false);
    expect(h.setInspectorWidth).not.toHaveBeenCalled();
  });

  it("navigates to owned tasks only in the authenticated foreground without mounting an inspector page", async () => {
    const extension: ExtensionCatalogEntryView = {
      id: `extension_${"a".repeat(32)}`, revision: 1n, owner: { kind: "resource", resourceId: "resource", discoveredRevision: `sha256:${"a".repeat(64)}`, resourceRevision: 1n },
      source: "local", installed: true, installState: "installed", name: "Sample", description: "", enabled: true,
      sidebarSupported: false, sidebarVisible: false, tools: [], commands: [], setup: { state: "ready", revision: 1n, fields: [] }, useSupported: true,
      permissions: [{ id: "runtime-managed-tasks", label: "Tasks", description: "", required: true, granted: true }]
    };
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const h = await fixture([], undefined, [extension]);
    const event = { requestId: "task-only", extensionId: extension.id, extensionRevision: 1n, sessionId: "two", ownedTask: true, focus: false };
    const first = h.taskViewWatchers.at(-1)!;
    await act(async () => first.onOpen({ ...event, extensionRevision: 2n }));
    await act(async () => first.onOpen({ ...event, focus: true }));
    focus.mockReturnValue(false);
    await act(async () => first.onOpen(event));
    expect(h.navigate).not.toHaveBeenCalled();
    focus.mockReturnValue(true);
    await act(async () => first.onOpen(event));
    expect(h.navigate).toHaveBeenCalledExactlyOnceWith({ kind: "session", sessionId: "two" });
    expect(h.openExtensionTaskView).not.toHaveBeenCalled();
    h.snapshot.extensions[0] = { ...extension, enabled: false };
    await h.render("one");
    await act(async () => first.onOpen(event));
    expect(h.navigate).toHaveBeenCalledOnce();
  });
  it("opens a plugin page in each task and ignores opens from a retired viewer", async () => {
    const extension: ExtensionCatalogEntryView = {
      id: `extension_${"a".repeat(32)}`, revision: 1n, owner: { kind: "resource", resourceId: "resource", discoveredRevision: `sha256:${"a".repeat(64)}`, resourceRevision: 1n },
      source: "local", installed: true, installState: "installed", name: "Sample", description: "", enabled: true, taskView: { title: "Task evidence" },
      sidebarSupported: false, sidebarVisible: false, tools: [], permissions: [], commands: [], setup: { state: "notRequired", revision: 1n, fields: [] }, useSupported: true
    };
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const h = await fixture([], undefined, [extension]);
    const event = { requestId: "open-one", extensionId: extension.id, extensionRevision: 1n, sessionId: "one", focus: false };
    const first = h.taskViewWatchers.at(-1)!;
    expect(first.focusedSessionId).toBe("one");
    await act(async () => first.onOpen(event));
    await settle();
    expect(h.openExtensionTaskView).toHaveBeenLastCalledWith(extension.id, 1n, "one", expect.any(AbortSignal));
    expect(h.host.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("Task evidence");

    await act(async () => first.onOpen({ ...event, requestId: "open-two", sessionId: "two" }));
    expect(h.navigate).not.toHaveBeenCalled();
    expect(h.openExtensionTaskView).toHaveBeenCalledTimes(1);
    await h.render("two");
    expect(first.signal.aborted).toBe(true);
    expect(h.openExtensionTaskView).toHaveBeenLastCalledWith(extension.id, 1n, "two", expect.any(AbortSignal));
    const second = h.taskViewWatchers.at(-1)!;
    expect(second.focusedSessionId).toBe("two");
    await act(async () => first.onOpen({ ...event, focus: true }));
    expect(h.navigate).not.toHaveBeenCalled();
    await act(async () => second.onOpen({ ...event, focus: true }));
    expect(h.navigate).toHaveBeenCalledExactlyOnceWith({ kind: "session", sessionId: "one" });
    await h.render("one");
    expect(h.openExtensionTaskView).toHaveBeenLastCalledWith(extension.id, 1n, "one", expect.any(AbortSignal));
    const originalPageSignal = h.openExtensionTaskView.mock.lastCall![3];

    h.snapshot.extensions[0] = { ...extension, enabled: false };
    await h.render("one");
    expect(originalPageSignal.aborted).toBe(true);
    expect(h.host.textContent).not.toContain("Task evidence");
    expect(h.taskViewWatchers.at(-1)!.signal.aborted).toBe(true);
  });

  it("opens a screen plugin task page once per appearance without acquiring a screen lease", async () => {
    const extension = { ...samplePlugin(), taskView: { title: "Phone tools" }, permissions: [
      { id: EXTENSION_LIVE_SCREEN_PERMISSION, granted: true, required: true, label: "Screens", description: "" }
    ] };
    const phone = create(ExtensionLiveScreenSchema, {
      extensionId: extension.id, extensionRevision: { value: extension.revision }, extensionName: extension.name,
      screenId: "phone", name: "Phone", platform: "android"
    });
    const tablet = create(ExtensionLiveScreenSchema, { ...phone, screenId: "tablet", name: "Tablet", platform: "ipados" });
    const list = vi.fn(async () => [phone, tablet]), owner = new AbortController();
    const source: TaskScreenAccess = { owner: owner.signal, list, open: vi.fn(async () => { throw new Error("No running viewer"); }) };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const header = document.body.appendChild(document.createElement("div"));
    const buttons = createRoot(header);
    roots.push(buttons);
    let revision = 0;
    const refresh = async (id = "one", generation = 1n, access = source) => {
      await act(async () => buttons.render(<TaskLiveScreens key={revision++} sessionId={id} generation={generation}
        read={() => ({ taskLiveScreens: () => access })} extensions={[extension]} t={t} />));
      await settle();
    };
    await refresh();
    expect(list).not.toHaveBeenCalled();
    focus.mockReturnValue(true);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(list).toHaveBeenCalledOnce();
    const h = await fixture([], undefined, [extension], 8, source);
    expect(h.openExtensionTaskView).toHaveBeenCalledExactlyOnceWith(extension.id, 1n, "one", expect.any(AbortSignal));
    expect(h.host.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("Phone tools");
    const closePage = async () => {
      await click(h.host, `button[aria-label="${t("inspector.closeNamedTab", { name: "Phone tools" })}"]`);
      await settle();
      expect(h.host.textContent).not.toContain("Phone tools");
    };
    await closePage();
    await refresh();
    expect(h.openExtensionTaskView).toHaveBeenCalledOnce();
    expect(header.querySelectorAll("button")).toHaveLength(1);
    expect(header.querySelector("button")?.getAttribute("aria-label")).toBe("Open Phone, Tablet · Sample plugin");
    expect(source.open).not.toHaveBeenCalled();
    await click(header, "button");
    await click(document, '[role="dialog"] button', "Open Phone · Sample plugin");
    await settle();
    expect(h.openExtensionTaskView).toHaveBeenCalledTimes(2);
    expect(source.open).toHaveBeenCalledExactlyOnceWith(phone, expect.objectContaining({ control: false }), expect.any(AbortSignal));
    await refresh();
    await closePage();
    list.mockResolvedValueOnce([]);
    await refresh();
    await refresh("two");
    await refresh("one", 2n);
    await refresh("one", 1n, { ...source, owner: new AbortController().signal });
    list.mockResolvedValueOnce([create(ExtensionLiveScreenSchema, { ...phone, extensionRevision: { ...phone.extensionRevision!, value: 2n } })]);
    await refresh();
    expect(h.openExtensionTaskView).toHaveBeenCalledTimes(2);
    await refresh();
    expect(h.openExtensionTaskView).toHaveBeenCalledTimes(3);
    expect(h.navigate).not.toHaveBeenCalled();
    expect(source.open).toHaveBeenCalledOnce();
    await closePage();
    const permission = extension.permissions[0]!;
    h.snapshot.extensions[0] = { ...extension, permissions: [{ ...permission, granted: false }] };
    await h.render("one");
    await refresh();
    expect(h.openExtensionTaskView).toHaveBeenCalledTimes(3);
  });

  it("backs off screen discovery failures and suspends the retired owner without replaying a viewer open", async () => {
    const extension = { ...samplePlugin(), permissions: [
      { id: EXTENSION_LIVE_SCREEN_PERMISSION, granted: true, required: true, label: "Screens", description: "" }
    ] };
    const list = vi.fn(async () => [create(ExtensionLiveScreenSchema, {
      extensionId: extension.id, extensionRevision: { value: extension.revision }, screenId: "phone", name: "Phone"
    })]).mockRejectedValueOnce(new ConnectError("Busy", Code.Unavailable)).mockRejectedValueOnce(new ConnectError("Busy", Code.Unavailable));
    const source: TaskScreenAccess = { owner: new AbortController().signal, list, open: vi.fn() };
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const header = document.body.appendChild(document.createElement("div"));
    const buttons = createRoot(header);
    roots.push(buttons);
    vi.useFakeTimers();
    try {
      const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
      await act(async () => buttons.render(<TaskLiveScreens sessionId="one" generation={1n}
        read={() => ({ taskLiveScreens: () => source })} extensions={[extension]} t={t} />));
      expect(list).toHaveBeenCalledOnce();
      await advance(15_000);
      expect(list).toHaveBeenCalledTimes(2);
      await advance(29_999);
      expect(list).toHaveBeenCalledTimes(2);
      await advance(1);
      expect(header.querySelector("button")).not.toBeNull();
      focus.mockReturnValue(false);
      await advance(60_000);
      expect(list).toHaveBeenCalledTimes(3);
      list.mockRejectedValueOnce(new ConnectError("Grant retired", Code.PermissionDenied));
      focus.mockReturnValue(true);
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      expect(header.querySelector("button")).toBeNull();
      await advance(180_000);
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      expect(list).toHaveBeenCalledTimes(4);
      expect(source.open).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("keeps native window subscriptions behind the advertised Inspector capabilities", async () => {
    const h = await fixture([], ["navigation.deepLinks"]);
    expect(h.onClosed).not.toHaveBeenCalled();
    expect(h.setInspectorWidth).not.toHaveBeenCalled();
    expect([...h.host.querySelectorAll('[role="tab"]')].some(tab => tab.textContent === t("context.title"))).toBe(true);
    await click(h.host, `button[aria-label="${t("a11y.inspectorTabActions")}"]`);
    expect([...h.host.querySelectorAll('[role="menuitem"]')].some(item => item.textContent === t("inspector.detachTab"))).toBe(false);
  });

  it("releases a failed terminal slot only on exit confirmation without discarding its tab", async () => {
    const h = await fixture([], undefined, [], 1);
    const failed = { ...terminal("one"), status: "failed" as const, failureCode: "HOST_EXITED" };
    const publish = terminalPanels.mock.calls.findLast(([id]) => id === failed.id)![1];
    await act(async () => publish(failed));
    await click(h.host, `button[aria-label="${t("inspector.addTab")}"]`);
    const newTerminal = () => [...h.host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(item => item.textContent === t("terminal.new"))!;
    expect(newTerminal().disabled).toBe(true);
    await act(async () => publish({ ...failed, exitConfirmed: true }));
    expect(newTerminal().disabled).toBe(false);
    await act(async () => publish(failed));
    expect(newTerminal().disabled).toBe(false);
    await act(async () => publish({ ...terminal("one"), generation: 2n }));
    expect(newTerminal().disabled).toBe(true);
    await act(async () => publish({ ...failed, generation: 2n, exitConfirmed: true }));
    await act(async () => newTerminal().click());
    await settle();
    expect(h.createTerminal).toHaveBeenCalledOnce();
    expect(h.host.querySelector('[aria-label="buffer-terminal-one"]')).not.toBeNull();
    expect(h.host.querySelector('[aria-label="buffer-terminal-created"]')).not.toBeNull();
  });

  it("moves a terminal between four-edge groups without losing its mounted buffer, then creates in that group", async () => {
    const h = await fixture();
    const buffer = h.host.querySelector<HTMLInputElement>('[aria-label="buffer-terminal-one"]')!; buffer.value = "unsent local buffer";
    await click(h.host, "[role=tab]", "Shell one");
    await menu(h.host, t("inspector.group.bottom"));
    const bottom = h.host.querySelector<HTMLElement>('[data-edge="bottom"]')!;
    expect(bottom.querySelector('[aria-label="buffer-terminal-one"]')).toBe(buffer); expect(buffer.value).toBe("unsent local buffer");
    await click(bottom, `button[aria-label="${t("inspector.addTab")}"]`);
    await click(bottom, "[role=menuitem]", t("terminal.new")); await settle();
    expect(h.createTerminal).toHaveBeenCalledWith("one", expect.any(String), "auto", 80, 24, expect.any(Object));
    expect(bottom.querySelector('[aria-label="buffer-terminal-created"]')).not.toBeNull();
  });

  it("retains the original task across selection changes, merges two tabs, and keeps failed closes in their window", async () => {
    const first = child("1"), second = child("2"), h = await fixture([first, second]);
    await click(h.host, "[role=tab]", "Shell one"); await menu(h.host, t("inspector.detachTab")); await settle();
    expect(first.ready).toHaveBeenCalledOnce();
    const originalBuffer = first.document.querySelector<HTMLInputElement>('[aria-label="buffer-terminal-one"]')!; originalBuffer.value = "kept across owner switch";
    await click(h.host, "[role=tab]", t("context.title")); await menu(h.host, t("inspector.detachTab")); await settle();
    expect(second.ready).toHaveBeenCalledOnce();
    await menu(first.document.body, t("inspector.moveToWindow", { name: t("context.title") })); await settle();
    expect(second.document.querySelectorAll('[role="tab"]')).toHaveLength(2);
    expect(second.document.querySelector('[aria-label="buffer-terminal-one"]')).toBe(originalBuffer);
    expect(originalBuffer.value).toBe("kept across owner switch");
    await h.render("two");
    expect(second.document.querySelector('[aria-label="buffer-terminal-one"]')).toBe(originalBuffer);
    h.closeTerminal.mockRejectedValueOnce(new Error("close result unknown"));
    await act(async () => { second.requestClose(); }); await settle();
    expect(h.closeTerminal).toHaveBeenCalledWith("one", "terminal-one", 1n);
    expect(second.close).not.toHaveBeenCalled();
    expect(second.document.querySelector('[role="alert"]')?.textContent).toContain("close result unknown");
    await act(async () => { second.requestClose(); }); await settle();
    expect(second.close).toHaveBeenCalledWith("user");
    expect(h.host.querySelector('[aria-label="buffer-terminal-two"]')).not.toBeNull();
  });

  it("keeps the newer sidebar placement when a hidden plugin window's identity arrives late", async () => {
    const extension = samplePlugin();
    const provisional = child("5"), h = await fixture([provisional], undefined, [extension]);
    const identity = Promise.withResolvers<string>();
    provisional.identity.mockImplementationOnce(() => identity.promise);
    await act(async () => openInspectorExtension(extension.id, "sidebar", h.owner));
    await click(h.host, "[role=tab]", "Sample plugin");
    await menu(h.host, t("inspector.detachTab"));
    expect(provisional.identity).toHaveBeenCalledOnce();
    expect(provisional.ready).not.toHaveBeenCalled();

    await act(async () => openInspectorExtension(extension.id, "sidebar", h.owner));
    await act(async () => identity.resolve(provisional.occurrence));
    await settle();

    expect(provisional.close).toHaveBeenCalledExactlyOnceWith("passive");
    expect(provisional.ready).not.toHaveBeenCalled();
    expect(h.host.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("Sample plugin");
    expect(readInspectorLayout(h.owner).plugins[inspectorExtensionIdentity(extension)]).toMatchObject({ mode: "sidebar", open: true });
  });

  it("reports the detached plugin's veto to the initiating layout reset", async () => {
    const extension = samplePlugin();
    const detached = child("6"), h = await fixture([detached], undefined, [extension]);
    h.openExtensionMainView.mockResolvedValue({ id: "surface", extensionId: extension.id, owner: extension.owner,
      endpoint: "/v1/extensions/main-views/surface/token/index.html", backendId: "backend", backendRevision: 1n,
      backendGeneration: 1, expiresAt: Date.now() + 60_000 });
    vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise<Response>(() => undefined));
    await act(async () => openInspectorExtension(extension.id, "window", h.owner));
    await settle();
    expect(detached.ready).toHaveBeenCalledOnce();

    const frame = detached.document.querySelector("iframe");
    if (frame?.contentWindow == null) throw new Error("The detached plugin frame did not mount.");
    const source = frame.contentWindow;
    const report = (data: unknown): void => {
      detached.window.dispatchEvent(new MessageEvent("message", { origin: "null", source, data }));
    };
    report({ type: "joko:extension-close-ready", version: 1 });
    const post = vi.spyOn(source, "postMessage");
    const result = vi.fn();
    let pending!: Promise<unknown>;
    await act(async () => { pending = resetClientLayout("node").then(result); });
    expect(result).not.toHaveBeenCalled();
    const [request] = post.mock.calls.find(([value]) => value.type === "joko:extension-close") ?? [];
    expect(request).toMatchObject({ version: 1, id: expect.any(String) });
    await act(async () => {
      report({ type: "joko:extension-close-result", version: 1, id: request.id, allowed: false });
      await pending;
    });

    expect(result).toHaveBeenCalledExactlyOnceWith(false);
    expect(detached.close).not.toHaveBeenCalled();
    expect(readInspectorLayout(h.owner).plugins[inspectorExtensionIdentity(extension)]).toMatchObject({ mode: "window", open: true });
  });

  it("returns crashed child tabs only to the same source and retires them when that source generation changes", async () => {
    const window = child("3"), replacement = child("4"), h = await fixture([window, replacement]);
    await menu(h.host, t("inspector.detachGroup")); await settle();
    await act(async () => { h.notifyClosed(window.occurrence, "child-failure"); }); await settle();
    expect(h.host.querySelector('[aria-label="buffer-terminal-one"]')).not.toBeNull();
    await menu(h.host, t("inspector.detachGroup")); await settle();
    // A new native generation may not inherit the old window's mounts.
    h.snapshot.sessions = h.snapshot.sessions.map(session => session.id === "one" ? { ...session, generation: 2n } : session);
    await h.render("two"); await settle();
    expect(replacement.close).toHaveBeenCalledWith("passive");
    expect(h.host.querySelector('[aria-label="buffer-terminal-two"]')).not.toBeNull();
    expect(h.host.querySelector('[aria-label="buffer-terminal-one"]')).toBeNull();
  });

  it("does not leak legacy --inspector-width onto the root document when mounted inside the dock layout", async () => {
    document.documentElement.style.removeProperty("--inspector-width");
    await fixture();
    expect(document.documentElement.style.getPropertyValue("--inspector-width")).toBe("");
  });
});

function samplePlugin(): ExtensionCatalogEntryView & { owner: Extract<ExtensionCatalogEntryView["owner"], { kind: "resource" }> } {
  return { id: `extension_${"b".repeat(32)}`, revision: 1n,
    owner: { kind: "resource", resourceId: "resource", discoveredRevision: `sha256:${"b".repeat(64)}`, resourceRevision: 1n },
    source: "local", installed: true, installState: "installed", name: "Sample plugin", description: "", enabled: true,
    mainView: { title: "Sample plugin", open: "sidebar" }, sidebarSupported: true, sidebarVisible: true,
    tools: [], permissions: [], commands: [], setup: { state: "notRequired", revision: 1n, fields: [] }, useSupported: true };
}

function task(id: string): SessionView { return { id, backendId: "backend", targetId: "target", name: id, state: "idle", pinned: false, archived: false, generation: 1n, fastMode: false, permissionMode: "ask", planMode: false, createdAt: 1, updatedAt: 1 }; }
function terminal(sessionId: string, suffix = sessionId): TerminalView { return { id: `terminal-${suffix}`, sessionId, targetId: "target", generation: 1n, status: "running", exitConfirmed: false, shellId: "auto", shellLabel: `Shell ${suffix}`, cwd: "D:/project", columns: 80, rows: 24, createdAt: 1, updatedAt: 1 }; }
function child(index: string) {
  const frame = document.body.appendChild(document.createElement("iframe")), window = frame.contentWindow!, occurrence = `${index.repeat(8)}-${index.repeat(4)}-4${index.repeat(3)}-8${index.repeat(3)}-${index.repeat(12)}`;
  let requestClose = (): void => undefined;
  const identity = vi.fn(async () => occurrence), ready = vi.fn(async () => undefined), close = vi.fn(async () => undefined);
  Object.defineProperty(window, "jokoInspectorDesktop", { configurable: true, value: { platform: "win32", window: {
    identity, ready, close, minimize: async () => undefined, toggleMaximize: async () => false,
    onCloseRequested: (callback: () => void) => { requestClose = callback; return () => { requestClose = () => undefined; }; }
  }, selectionContextMenu: { onAddToChat: () => () => undefined } } satisfies JokoInspectorDesktopApi });
  return { window, document: window.document, occurrence, identity, ready, close, requestClose: () => requestClose() };
}
async function fixture(children: readonly ReturnType<typeof child>[] = [], capabilities: readonly string[] = ["inspector.detach", "inspector.tabs"],
  extensions: ExtensionCatalogEntryView[] = [], maximumTerminals = 8, screens?: TaskScreenAccess) {
  const snapshot = { ...emptySnapshot(), sessions: [task("one"), task("two")], extensions } as AppSnapshot & { sessions: SessionView[]; extensions: ExtensionCatalogEntryView[] };
  const state = { activeProfile: { id: "profile", deviceId: "device", serverId: "node", name: "Node", origin: "http://127.0.0.1:4315" }, connectionGeneration: 1,
    ready: false, connectionState: "connected", preferences: DEFAULT_UI_PREFERENCES, effectiveLocale: "en", snapshot, route: { kind: "session", sessionId: "one" } as AppController["state"]["route"] };
  const createTerminal = vi.fn(async (sessionId: string, _requestId: string, _shellId: string, _columns: number, _rows: number, _palette: TerminalPaletteView) => terminal(sessionId, "created")),
    closeTerminal = vi.fn(async (_sessionId: string, _terminalId: string, _generation: bigint) => undefined);
  const taskViewWatchers: Array<{ focusedSessionId?: string; signal: AbortSignal; onOpen: (event: ExtensionTaskViewOpenView) => void }> = [];
  const navigate = vi.fn(), openExtensionTaskView = vi.fn((_id: string, _revision: bigint, _sessionId: string, signal: AbortSignal) => new Promise<never>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  const openExtensionMainView = vi.fn((_id: string, _revision: bigint, signal: AbortSignal): Promise<ExtensionMainViewSurfaceView> => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  const controller = { state, createTerminal, closeTerminal, navigate, setInspectorOpen: vi.fn(async () => undefined), releaseArtifactUrl: vi.fn(),
    extensionCardApi: () => ({ taskLiveScreens: () => screens }),
    getExtension: vi.fn(async () => ({ extensions })), openExtensionTaskView, openExtensionMainView, closeExtensionMainView: vi.fn(async () => true),
    watchExtensionTaskViews: (focusedSessionId: string | undefined, signal: AbortSignal, onOpen: (event: ExtensionTaskViewOpenView) => void) => {
      taskViewWatchers.push({ focusedSessionId, signal, onOpen });
      return new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    },
    getTerminalCapabilities: vi.fn(async () => ({ support: "supported", shells: [{ id: "auto", label: "Auto" }], defaultShellId: "auto", canList: true, maximumTerminals, maximumInputBytes: 32_768, maximumColumns: 500, maximumRows: 300 })),
    listTerminals: vi.fn(async (sessionId: string) => [terminal(sessionId)]), getTerminal: vi.fn(async (sessionId: string) => terminal(sessionId)) } as unknown as AppController;
  const listeners = new Set<(event: { occurrence: string; reason: "user" | "child-failure" }) => void>();
  const onClosed = vi.fn((listener: (event: { occurrence: string; reason: "user" | "child-failure" }) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; });
  const setInspectorWidth = vi.fn(async (_width: number) => undefined);
  Object.defineProperty(window, "jokoDesktop", { configurable: true, value: { capabilities, layout: { setInspectorWidth }, inspectorWindow: { activate: vi.fn(async () => true), onClosed } } });
  const queue = [...children]; vi.spyOn(window, "open").mockImplementation(() => queue.shift()?.window ?? null);
  vi.spyOn(window, "requestAnimationFrame").mockImplementation(callback => { callback(0); return 1; });
  const host = document.body.appendChild(document.createElement("div")); host.className = "app";
  const root = createRoot(host); roots.push(root);
  const render = async (id: string, open = true, scope: "default" | "partner" | "group" = "default"): Promise<void> => {
    state.route = scope === "group" ? { kind: "partners", groupId: "room" } : { kind: "session", sessionId: id, ...(scope === "partner" ? { partnerId: "person" } : {}) };
    await act(async () => root.render(<InspectorWorkspace controller={controller} snapshot={snapshot} session={scope === "group" ? undefined : snapshot.sessions.find(session => session.id === id)} timeline={[]} open={open} t={t} runAction={(_key, action) => { void action().catch(() => undefined); }} onClose={() => undefined} onSelectionQuote={() => undefined} />)); await settle(); };
  await render("one");
  return { host, render, snapshot, createTerminal, closeTerminal, navigate, openExtensionTaskView, openExtensionMainView, taskViewWatchers, onClosed, setInspectorWidth,
    owner: inspectorLayoutOwner(state.activeProfile)!, notifyClosed: (occurrence: string, reason: "user" | "child-failure") => { for (const listener of listeners) listener({ occurrence, reason }); } };
}
async function click(root: ParentNode, selector: string, text?: string): Promise<void> {
  const button = [...root.querySelectorAll<HTMLButtonElement>(selector)].find(candidate => text === undefined || candidate.textContent === text);
  expect(button, `${selector}: ${text ?? ""}`).toBeDefined(); await act(async () => button!.click());
}
async function menu(root: ParentNode, item: string): Promise<void> { await click(root, `button[aria-label="${t("a11y.inspectorTabActions")}"]`); await click(root, '[role="menuitem"]', item); }
async function settle(): Promise<void> { await act(async () => { for (let index = 0; index < 24; index++) await Promise.resolve(); }); }
