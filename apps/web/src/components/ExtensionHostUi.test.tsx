// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { AppController } from "../controller.js";
import { translate } from "../i18n.js";
import type { InteractionView, ExtensionLiveStatusView, SessionView } from "../model.js";
import { ExtensionComposerLayer, ExtensionControlPrompt, ExtensionHostUiScope, ExtensionHostUiSlot, ExtensionSelectionActions } from "./ExtensionHostUi.js";
import { readSelectionInStream, SelectionQuoteButton } from "./SelectionQuoteButton.js";

const t = (key: Parameters<typeof translate>[1]) => translate("en", key);
const roots: Root[] = [];
beforeAll(() => { (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
afterEach(async () => { for (const root of roots.splice(0)) await act(async () => root.unmount()); document.body.replaceChildren(); });

const control = { invokesTool: true, position: "composer.header", taskScoped: true, inline: false, status: false };
const entry = { id: "original", revision: 3n, name: "Test", installed: true, enabled: true, installState: "installed", setup: { state: "ready" },
  owner: { kind: "resource" }, hostUi: { contributions: [
    { ...control, contributionId: "dynamic", title: "Plugin options", dynamicItems: true },
    { ...control, contributionId: "select", title: "Priority", options: [{ value: "urgent", title: "Urgent", disabled: false }] }
  ] } };
const choices = { items: [{ value: "one", title: "One", disabled: false }, { value: "two", title: "Two", disabled: true }], selectionToken: "bound" };
function fixture(run: NonNullable<AppController["runExtensionHostUi"]>) {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  roots.push(root);
  const controller = { state: { activeProfile: { id: "profile", serverId: "server" }, connectionState: "connected", connectionGeneration: 1,
    snapshot: { extensionCatalogRevision: 3n, extensions: [entry] } }, listExtensions: vi.fn(async () => ({ extensions: [entry] })),
    runExtensionHostUi: run } as unknown as AppController;
  return async (generation: bigint) => act(async () => root.render(<ExtensionHostUiScope controller={controller} t={t}
    session={{ id: "task", generation } as SessionView}><ExtensionHostUiSlot position="composer.header" t={t} /></ExtensionHostUiScope>));
}
it("reviews plugin controls only on a verified task, cancels stale confirmation and checks the original decision after loss", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  roots.push(root);
  const review = { ...entry, hostUi: undefined, hostUiPromptDeferred: false,
    setup: { state: "ready", attemptId: "completed", fields: [{ id: "extension-host-ui", kind: "confirmation" }] },
    permissions: [{ id: "extension-host-ui", granted: false, description: "Adds a task button" }] };
  let retained = false;
  const reviewHostUi = vi.fn(async () => { retained = true; throw new Error("Uncertain"); });
  const checkOriginal = vi.fn(async () => ({ state: "succeeded" }));
  const render = async (sessionId: string, guest = false, visible = true) => {
    const controller = { state: { activeProfile: { id: "profile", serverId: "server" }, connectionState: "connected", connectionGeneration: 1,
      sessionAccess: { role: guest ? "guest" : "owner" }, snapshot: { extensionCatalogRevision: 3n, extensions: [review] } },
      extensionSettingsApi: () => ({ reviewHostUi, checkOriginal, pending: async () => retained
        ? { kind: "reviewExtensionHostUi", operationId: "original-review" } : undefined }),
      listExtensions: vi.fn(async () => ({ extensions: visible ? [review] : [] })) } as unknown as AppController;
    await act(async () => root.render(<ExtensionHostUiScope controller={controller} t={t}
      session={{ id: sessionId, generation: 1n } as SessionView}><ExtensionControlPrompt t={t} /></ExtensionHostUiScope>));
  };
  const button = (label: string) => Array.from(document.querySelectorAll("button")).find(item => item.textContent === label);
  await render("shared", true);
  expect(button("Enable controls")).toBeUndefined();
  await render("excluded", false, false);
  expect(button("Enable controls")).toBeUndefined();
  await render("original");
  await act(async () => button("Enable controls")!.click());
  expect(document.body.textContent).toContain("Adds a task button");
  expect(document.activeElement).toBe(button("Cancel"));
  await render("replacement");
  expect(button("Confirm")).toBeUndefined();
  expect(reviewHostUi).not.toHaveBeenCalled();
  await act(async () => button("Later")!.click());
  expect(reviewHostUi).toHaveBeenCalledWith(review, "defer", expect.anything());
  await act(async () => button("Check original result")!.click());
  expect(checkOriginal).toHaveBeenCalledWith(expect.objectContaining({ operationId: "original-review" }), expect.anything());
  expect(reviewHostUi).toHaveBeenCalledOnce();
});

it("requests plugin controls only for the rendered generation and retires the old review on activation", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  roots.push(root);
  const review = { ...entry, hostUi: undefined, hostUiPromptDeferred: false,
    setup: { state: "ready", attemptId: "completed", fields: [{ id: "extension-host-ui", kind: "confirmation" }] },
    permissions: [{ id: "extension-host-ui", granted: false, description: "Adds a task button" }] };
  const reviewHostUi = vi.fn();
  const listExtensions = vi.fn(async (_options: { expectedSessionGeneration?: bigint }) => ({ extensions: [review] }));
  listExtensions.mockRejectedValueOnce(new Error("The runtime activated a new generation."));
  const controller = { state: { activeProfile: { id: "profile", serverId: "server" }, connectionState: "connected",
    connectionGeneration: 1, snapshot: { extensionCatalogRevision: 3n, extensions: [review] } }, listExtensions,
    extensionSettingsApi: () => ({ reviewHostUi, checkOriginal: vi.fn(), pending: async () => undefined })
  } as unknown as AppController;
  const render = (generation: bigint) => act(async () => root.render(<ExtensionHostUiScope controller={controller} t={t}
    session={{ id: "original", generation } as SessionView}><ExtensionControlPrompt t={t} /></ExtensionHostUiScope>));
  const enable = () => Array.from(document.querySelectorAll("button")).find(item => item.textContent === "Enable controls");
  await render(1n);
  expect(enable()).toBeUndefined();
  await render(2n);
  await act(async () => enable()!.click());
  const dialog = document.querySelector('[role="alertdialog"]');
  expect(dialog).not.toBeNull();
  await render(2n);
  expect(document.querySelector('[role="alertdialog"]')).toBe(dialog);
  await render(3n);
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  expect(listExtensions.mock.calls.map(([request]) => request.expectedSessionGeneration)).toEqual([1n, 2n, 3n]);
  expect(reviewHostUi).not.toHaveBeenCalled();
});

it("keeps only approved status slots for the original paired device and retires them on revocation", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  roots.push(root);
  const remote = { ...entry, hostUi: { contributions: [...entry.hostUi.contributions,
    { ...control, contributionId: "foreign", title: "Local status", position: "statusbar" },
    { ...control, contributionId: "bad", title: "Other", position: "composer.header", remoteSessions: true },
    { ...control, contributionId: "device", title: "Ping", position: "statusbar", remoteSessions: true },
    { contributionId: "paired", title: "Waiting", position: "statusbar.trailing", remoteSessions: true, status: true }
  ] } };
  const listExtensions = vi.fn(async () => ({ extensions: [remote] }));
  const run = vi.fn<NonNullable<AppController["runExtensionHostUi"]>>(async () => undefined);
  const peer = { controllerDeviceId: "original", targetDeviceId: "desktop" };
  const render = async (id: string, effective = true, presence = "online", revision = 2n) => {
    const controller = { state: { activeProfile: { id: "profile", serverId: "server", deviceId: id }, connectionState: "connected",
      connectionGeneration: 1, snapshot: { extensionCatalogRevision: 3n, extensions: [remote],
        devices: [{ id: "desktop", revision: 3n, presence, kind: "desktop", remoteControlEnabled: true }],
        deviceControlRelations: [{ ...peer, outboundEnabled: true, inboundAllowed: true, effective, revision }] } },
      listExtensions, runExtensionHostUi: run } as unknown as AppController;
    await act(async () => root.render(<ExtensionHostUiScope controller={controller} t={t}
      session={{ id: "task", generation: 1n, remoteWorkspace: { ...peer, kind: "device_peer", workspaceRoot: "/project" } } as SessionView}>
      <ExtensionHostUiSlot position="composer.header" t={t} />
      <ExtensionHostUiSlot position="statusbar" t={t} />
      <ExtensionHostUiSlot position="statusbar.trailing" t={t} />
    </ExtensionHostUiScope>));
  };
  await render("another");
  await render("original", false);
  await render("original", true, "offline");
  expect(listExtensions).not.toHaveBeenCalled();
  await render("original");
  expect(document.body.textContent).toBe("PingWaiting");
  await act(async () => document.querySelector("button")!.click());
  expect(run).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "task", generation: 1n,
    remoteStatus: { ...peer, targetDeviceRevision: "3", relationRevision: "2" } }), expect.anything());
  await render("original", false);
  expect(document.body.textContent).toBe("");
  await render("original", true, "online", 4n);
  expect(listExtensions).toHaveBeenCalledTimes(2);
  expect(document.body.textContent).toBe("PingWaiting");
  expect(run).toHaveBeenCalledOnce();
});

it("subscribes only from the visible paired task pane and retires status snapshots, actions and late messages with the original owner", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  roots.push(root);
  const live = { ...control, position: "statusbar", remoteSessions: true, liveStatus: true };
  const remote = { ...entry, hostUi: { contributions: [
    { ...live, contributionId: "action", title: "Check" },
    { ...live, contributionId: "view", title: "Details", invokesTool: false },
    { ...live, contributionId: "label", title: "Awaiting", status: true, invokesTool: false, position: "statusbar.trailing" }
  ] } };
  const signals: AbortSignal[] = [];
  const send: ((snapshot: ExtensionLiveStatusView) => void)[] = [];
  const observeExtensionStatus = vi.fn<NonNullable<AppController["observeExtensionStatus"]>>(async function* (_, signal) {
    const index = signals.push(signal) - 1;
    do { yield await new Promise<ExtensionLiveStatusView>(resolve => { send[index] = resolve; }); } while (!signal.aborted);
  });
  const run = vi.fn<NonNullable<AppController["runExtensionHostUi"]>>(async () => undefined);
  const peer = { controllerDeviceId: "original", targetDeviceId: "target" };
  const controller = { state: { activeProfile: { id: "profile", serverId: "server", deviceId: "original" },
    connectionState: "connected", connectionGeneration: 1, snapshot: { extensionCatalogRevision: 3n, extensions: [remote],
      devices: [{ id: "target", revision: 3n, presence: "online", kind: "desktop", remoteControlEnabled: true }],
      deviceControlRelations: [{ ...peer, outboundEnabled: true, inboundAllowed: true, effective: true, revision: 2n }] } },
    listExtensions: async () => ({ extensions: [remote] }), observeExtensionStatus, runExtensionHostUi: run } as unknown as AppController;
  const render = async (generation: bigint, statusBar = true) => act(async () => root.render(
    <ExtensionHostUiScope controller={controller} t={t} statusBar={statusBar}
      session={{ id: "task", generation, remoteWorkspace: { ...peer, kind: "device_peer", workspaceRoot: "/project" } } as SessionView}>
      <ExtensionHostUiSlot position="statusbar" t={t} />
      <ExtensionHostUiSlot position="statusbar.trailing" t={t} />
    </ExtensionHostUiScope>));
  const publish = async (index: number, title: string, disabled = false, visible = true) => act(async () => send[index]!({
    subscriptionId: "subscription-" + index, controls: [
      { contributionId: "action", title: "Live", visible, disabled }, { contributionId: "view", visible, disabled },
      { contributionId: "label", title, visible: true, disabled: false }
    ]
  }));
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const change = async (value: DocumentVisibilityState) => act(async () => {
    visibility.mockReturnValue(value); document.dispatchEvent(new Event("visibilitychange"));
  });
  try {
    await render(1n, false);
    expect(observeExtensionStatus).not.toHaveBeenCalled();
    await render(1n);
    expect(observeExtensionStatus).toHaveBeenCalledWith({ extensionId: "original", revision: 3n, sessionId: "task", generation: 1n,
      remoteStatus: { ...peer, targetDeviceRevision: "3", relationRevision: "2" } }, signals[0]);
    expect(document.body.textContent).toBe("");
    await publish(0, "Busy", true);
    expect(document.body.textContent).toBe("LiveDetailsBusy");
    expect(document.querySelectorAll("button:disabled")).toHaveLength(2);
    await publish(0, "Hidden", false, false);
    expect(document.body.textContent).toBe("Hidden");
    await publish(0, "Ready");
    await act(async () => document.querySelector("button")!.click());
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ id: "action", statusSubscriptionId: "subscription-0" }), expect.anything());
    await change("hidden");
    expect(signals[0]!.aborted).toBe(true);
    expect(document.body.textContent).toBe("");
    await change("visible");
    await publish(1, "Fresh");
    await publish(0, "Late");
    expect(document.body.textContent).toBe("LiveDetailsFresh");
    await render(2n);
    expect(signals[1]!.aborted).toBe(true);
    await publish(1, "Stale");
    expect(document.body.textContent).toBe("");
    await publish(2, "Replacement");
    expect(document.body.textContent).toBe("LiveDetailsReplacement");
    await render(2n, false);
    await publish(2, "Closed");
    expect(document.body.textContent).toBe("");
  } finally { visibility.mockRestore(); }
});

it("offers only explicit plugin choices and invokes the displayed item on the verified original task", async () => {
  const run = vi.fn<NonNullable<AppController["runExtensionHostUi"]>>(async input => input.list ? choices : undefined);
  await fixture(run)(7n);
  const buttons = Array.from(document.querySelectorAll("button"));
  expect(buttons.map(item => item.textContent)).toEqual(["One", "Two"]);
  expect(buttons[1]!.disabled).toBe(true);
  await act(async () => buttons[0]!.click());
  expect(run.mock.calls[1]?.[0]).toEqual({ extensionId: "original", revision: 3n, sessionId: "task", generation: 7n, kind: "contribution",
    id: "dynamic", value: "one", selectionToken: "bound" });
  const select = document.querySelector("select")!;
  await act(async () => { select.value = "urgent"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(run.mock.calls.at(-1)?.[0]).toMatchObject({ extensionId: "original", sessionId: "task", generation: 7n, id: "select", value: "urgent" });
});
it.each(["task", "reconnect", "revoked", "other approval"])("keeps the original pending control inert and retires it on %s", async change => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  roots.push(root);
  let release!: () => void;
  const run = vi.fn<NonNullable<AppController["runExtensionHostUi"]>>(async input => {
    if (input.list) return choices;
    await new Promise<void>(resolve => { release = resolve; });
  });
  const render = async (prompt = false, switched = false) => {
    const extensions = switched && change === "revoked" ? [] : [entry];
    const controller = { state: { activeProfile: { id: "original", serverId: "local", origin: "https://orchestrator.example/" },
      connectionGeneration: switched && change === "reconnect" ? 2 : 1, connectionState: "connected",
      snapshot: { extensionCatalogRevision: 3n, extensions } }, listExtensions: vi.fn(async () => ({ extensions })),
      runExtensionHostUi: run } as unknown as AppController;
    const session = { id: switched && change === "task" ? "another" : "task", generation: 7n } as SessionView;
    const interaction = prompt ? { kind: "permission", id: "mcp-app-permission-request", sessionId: "task", generation: 7n,
      permissionSubject: { kind: "customTool", toolId: switched && change === "other approval" ? "foreign/approved" : "original-runtime/approved",
        displayName: "approved", arguments: [] } } as unknown as InteractionView : undefined;
    await act(async () => root.render(<ExtensionHostUiScope controller={controller} t={t} session={session}>
      <ExtensionComposerLayer interaction={interaction} hidden={false}><ExtensionHostUiSlot position="composer.header" t={t} /></ExtensionComposerLayer>
    </ExtensionHostUiScope>));
  };
  await render();
  const control = document.querySelector("button")!;
  await act(async () => control.click());
  const signal = run.mock.calls[1]![1];
  await render(true);
  expect(control.isConnected).toBe(true);
  expect(control.closest("[hidden][inert]")).not.toBeNull();
  expect(signal.aborted).toBe(false);
  await render(true, true);
  expect(signal.aborted).toBe(true);
  expect(control.isConnected).toBe(false);
  await act(async () => release());
});

it("retires a late dynamic plugin list on a same-ID generation change", async () => {
  let release!: () => void;
  const run = vi.fn<NonNullable<AppController["runExtensionHostUi"]>>(async input => {
    if (input.generation === 7n) await new Promise<void>(resolve => { release = resolve; });
    return input.generation === 7n ? choices : { selectionToken: "new", items: [] };
  });
  const render = fixture(run);
  await render(7n);
  await render(8n);
  expect(run.mock.calls[0]?.[1].aborted).toBe(true);
  await act(async () => release());
  expect(document.body.textContent).not.toContain("One");
  expect(run.mock.calls[1]?.[0]).toMatchObject({ generation: 8n, list: true });
});

it("keeps a mouse selection across a timeline refresh before the next frame and commits to the latest recipient", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  roots.push(root);
  const containerRef = { current: document.body.appendChild(document.createElement("section")) };
  const reply = containerRef.current.appendChild(document.createElement("article"));
  reply.dataset.selectionQuoteMessageId = "answer";
  reply.dataset.selectionQuoteRole = "assistant";
  const text = reply.appendChild(document.createTextNode("Visible reply"));
  const original = vi.fn(), latest = vi.fn();
  const render = (sessionId: string, onCommit: typeof latest) => act(() => root.render(
    <SelectionQuoteButton sessionId={sessionId} label="Add" onCommit={onCommit} containerRef={containerRef} />
  ));
  const select = () => {
    const selection = window.getSelection()!;
    selection.setBaseAndExtent(text, 0, text, text.length);
    Object.defineProperty(selection.getRangeAt(0), "getClientRects", { value: () => [new DOMRect(160, 120, 70, 16)] });
    document.dispatchEvent(new MouseEvent("mouseup"));
  };
  const frame = () => act(async () => { await new Promise<void>(resolve => requestAnimationFrame(() => resolve())); });
  const button = () => document.querySelector<HTMLButtonElement>(".selection-quote-button");
  render("task", original);
  select();
  render("task", latest);
  await frame();
  expect(button()).not.toBeNull();
  act(() => button()!.click());
  expect(latest).toHaveBeenCalledWith(expect.objectContaining({ text: "Visible reply" }));
  expect(original).not.toHaveBeenCalled();
  select();
  render("different", latest);
  await frame();
  expect(button()).toBeNull();
  select();
  containerRef.current.dispatchEvent(new Event("scroll"));
  await frame();
  expect(button()).toBeNull();
});

it.each(["copy", "collapse", "other scroll"])("checks the original mouse selection before painting after %s", async change => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  roots.push(root);
  const containerRef = { current: document.body.appendChild(document.createElement("section")) };
  const sibling = document.body.appendChild(document.createElement("aside"));
  const reply = containerRef.current.appendChild(document.createElement("article"));
  reply.dataset.selectionQuoteMessageId = "answer";
  reply.dataset.selectionQuoteRole = "assistant";
  const text = reply.appendChild(document.createTextNode(" Original answer "));
  const selected = window.getSelection()!;
  const onCommit = vi.fn();
  const select = () => {
    selected.setBaseAndExtent(text, 0, text, text.length);
    Object.defineProperty(selected.getRangeAt(0), "getClientRects", { value: () => [new DOMRect(160, 120, 70, 16)] });
  };
  const frame = () => act(async () => { await new Promise<void>(resolve => requestAnimationFrame(() => resolve())); });
  const button = () => document.querySelector(".selection-quote-button");
  const copy = (origin: HTMLElement) => act(() => {
    expect(origin.dispatchEvent(new Event("copy", { bubbles: true, cancelable: true }))).toBe(true);
  });
  const render = (dismissOnCopy: boolean) => act(() => root.render(
    <SelectionQuoteButton sessionId="task" label="Add" onCommit={onCommit} containerRef={containerRef} dismissOnCopy={dismissOnCopy} />
  ));
  render(true);
  select();
  reply.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  if (change === "copy") copy(reply);
  if (change === "collapse") {
    selected.removeAllRanges();
    document.dispatchEvent(new Event("selectionchange"));
    select(); // No further pointer release for this selection.
  }
  if (change === "other scroll") sibling.dispatchEvent(new Event("scroll"));
  await frame();
  expect(!!button()).toBe(change === "other scroll");
  reply.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  await frame();
  copy(sibling);
  expect(button()).not.toBeNull();
  copy(reply);
  expect(button()).toBeNull();
  expect(selected.toString()).toBe(" Original answer ");
  expect(onCommit).not.toHaveBeenCalled();
  render(false);
  reply.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  await frame();
  copy(reply);
  expect(button()).not.toBeNull();
  selected.removeAllRanges();
});

it("invokes only the latest assistant body selection and keeps task approval independent of the floating toolbar", async () => {
  const snippet = { ...control, position: "message.selection", contributionId: "quote", title: "Use text" };
  const plugin = { ...entry, hostUi: { contributions: [snippet,
    { ...snippet, contributionId: "user", title: "User only", match: { roles: ["user"] } }] } };
  const container = document.body.appendChild(document.createElement("section"));
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  roots.push(root);
  const reply = container.appendChild(document.createElement("article"));
  reply.dataset.selectionQuoteMessageId = "answer";
  reply.dataset.selectionQuoteRole = "assistant";
  const body = reply.appendChild(document.createElement("div"));
  body.dataset.extensionSelection = "";
  const text = body.appendChild(document.createTextNode(" Original answer " + "x".repeat(127_982) + "🌲end"));
  const selection = window.getSelection()!;
  const select = (start: number, end: number) => {
    selection.setBaseAndExtent(text, start, text, end);
    Object.defineProperty(selection.getRangeAt(0), "getClientRects", { value: () => [new DOMRect(160, 120, 70, 16)] });
  };
  select(0, text.length);
  const anchor = readSelectionInStream("task", container)!;
  expect(anchor.pluginText).toBe(text.data.slice(0, 127_999));
  expect(anchor.quote.text.length).toBeLessThan(128_000);
  expect(readSelectionInStream("task", container, true)?.pluginText).toBeUndefined();
  expect(readSelectionInStream("task", container, false, { sourcePath: "a.txt" })?.pluginText).toBeUndefined();
  delete body.dataset.extensionSelection;
  expect(readSelectionInStream("task", container)?.pluginText).toBeUndefined();
  body.dataset.extensionSelection = "";
  let finish!: () => void, fail!: () => void;
  const run = vi.fn<NonNullable<AppController["runExtensionHostUi"]>>(() => new Promise((resolve, reject) => {
    finish = () => resolve(undefined);
    fail = () => reject(new Error("private plugin detail"));
  }));
  const controller = { state: { activeProfile: { id: "profile", serverId: "server" }, connectionState: "connected",
    connectionGeneration: 1, snapshot: { extensionCatalogRevision: 3n, extensions: [plugin] } },
    listExtensions: vi.fn(async () => ({ extensions: [plugin] })), runExtensionHostUi: run } as unknown as AppController;
  const render = async (generation: bigint) => act(async () => root.render(<ExtensionHostUiScope controller={controller} t={t}
    session={{ id: "task", generation } as SessionView}>
    <SelectionQuoteButton dismissOnCopy sessionId="task" label="Add" onCommit={vi.fn()} containerRef={{ current: container }}
      renderSelectionActions={acquire => <ExtensionSelectionActions sessionId="task" acquire={acquire} />} />
  </ExtensionHostUiScope>));
  const open = async () => act(async () => {
    select(0, 17);
    document.dispatchEvent(new MouseEvent("mouseup"));
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  });
  const button = () => document.querySelector<HTMLButtonElement>("[data-plugin-selection]")!;
  await render(7n);
  await open();
  expect(document.querySelectorAll("[data-plugin-selection]")).toHaveLength(1);
  expect(run).not.toHaveBeenCalled();
  await act(async () => { select(9, 17); document.dispatchEvent(new Event("selectionchange")); });
  await act(async () => { button().click(); button().click(); });
  expect(run).toHaveBeenCalledOnce();
  expect(run.mock.calls[0]![0]).toEqual({ sessionId: "task", generation: 7n, extensionId: "original", revision: 3n,
    id: "quote", kind: "contribution", selectedText: " answer " });
  await act(async () => { select(1, 9); document.dispatchEvent(new Event("selectionchange")); finish(); });
  expect(selection.toString()).toBe("Original");
  await act(async () => button().click());
  await act(async () => { document.dispatchEvent(new Event("scroll")); });
  expect(button()).toBeNull();
  expect(run.mock.calls[1]![1].aborted).toBe(false);
  await act(async () => fail());
  expect(document.querySelector("[role=alert]")?.textContent).toContain(t("extensions.hostUi.actionFailed"));
  expect(document.body.textContent).not.toContain("private plugin detail");
  await open();
  await act(async () => button().click());
  await act(async () => { body.dispatchEvent(new Event("copy", { bubbles: true })); });
  expect(button()).toBeNull();
  expect(selection.toString()).toBe(" Original answer ");
  expect(run.mock.calls[2]![1].aborted).toBe(false);
  await render(8n);
  expect(run.mock.calls[2]![1].aborted).toBe(true);
  await act(async () => finish());
  expect(selection.toString()).toBe(" Original answer ");
  selection.removeAllRanges();
});
