// @vitest-environment jsdom

import { act, createElement } from "react";
import { withSidebarOwnerLayout } from "./sidebar-layout.js";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppWithController, reserveMessageDeepLinkHistoryPage } from "./App.js";
import { currentAppShortcutPlatform } from "./app-shortcuts.js";
import { machineCacheFromSnapshot, normalizeMachineCache } from "./machine-federation.js";
import { OfflineInboxJournal, offlineInboxOwner } from "@joko/contracts";
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import * as wire from "@joko/contracts";
import { CONVERSATION_KEYWORD_DEBOUNCE_MS } from "./components/Sidebar.js";
import { useAppController, type AppController, type ControllerState } from "./controller.js";
import { DEFAULT_UI_PREFERENCES, LocalState } from "./local-state.js";
import { emptyTaskTeams } from "./task-teams.test-support.js";
import { addSessionSplit, writeSessionSplitLayout } from "./session-split-layout.js";
import { workspaceDocumentController } from "./workspace-document-controller.js";
import { visibleLinkedProject } from "./project-link-navigation.js";
import { registerWorkspaceDocumentLeaveGate } from "./workspace-document-lifecycle.js";
import { acquireStartupUpdateInteractionBarrier } from "./startup-update-interaction.js";
import {
  emptySnapshot,
  type ScheduleRunHistoryView,
  type ScheduleView,
  type SessionAttentionView,
  type SessionView,
  type TimelineHistoryCursorView,
  type TimelineItemView
} from "./model.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const originalScrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo");
const originalScrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
const renderedApps = new Set<() => Promise<void>>();
beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value: vi.fn() });
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  // This App boundary owns handoff and message traversal; provide a normal
  // occupied viewport so jsdom's zero dimensions do not request extra history.
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(600);
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(1_200);
});

afterEach(async () => {
  for (const dispose of [...renderedApps]) await dispose();
  Reflect.deleteProperty(window, "jokoDesktop");
  window.location.hash = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  if (originalScrollTo) Object.defineProperty(HTMLElement.prototype, "scrollTo", originalScrollTo);
  else Reflect.deleteProperty(HTMLElement.prototype, "scrollTo");
  if (originalScrollIntoView) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", originalScrollIntoView);
  else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
});

describe("visible Worker attention", () => {
  const local = { ...session("worker-local"), collaborationWorker: true };
  const incoming = { ...session("worker-incoming"),
    pairedWorkerOrigin: { deviceName: "Lead PC", leadTitle: "Owner", released: false } };
  const fixture = (sessions: readonly SessionView[], connectionGeneration = 1): ControllerState => {
    const base = connectedState({ route: { kind: "session", sessionId: local.id }, sessions });
    const profile = { ...base.activeProfile!, serverId: "worker-attention" };
    return { ...base, profiles: [profile], activeProfile: profile, connectionGeneration,
      snapshot: { ...base.snapshot, generation: 5n,
        backends: [{ id: "backend", name: "Pi", version: "1", health: "healthy",
          capabilities: new Map([["session.attention", { name: "session.attention", supported: true, options: [] }]]) }] } };
  };
  beforeEach(() => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1600);
    writeSessionSplitLayout("worker-attention", addSessionSplit({}, incoming.id, local.id, "right"));
  });
  afterEach(() => { writeSessionSplitLayout("worker-attention", {}); });

  it("only reads completed Workers in foreground panes, including the paired secondary and excluding the hidden route", async () => {
    const acknowledgeSessionAttention = vi.fn(async () => undefined);
    const view = renderApp(fixture([local, incoming]), { acknowledgeSessionAttention });
    await view.render();
    const peer = view.container.querySelector<HTMLElement>('[data-session-split-pane="worker-incoming"]')!;
    await act(async () => { peer.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); });
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(345);
    await act(async () => { window.dispatchEvent(new Event("resize")); window.dispatchEvent(new Event("blur")); });
    const state = fixture([{ ...local, attention: attention("done", 12n) }, { ...incoming, attention: attention("done", 18n) }]);
    await view.render(state);
    expect(view.container.querySelector('[data-session-split-pane="worker-local"]')).toBeNull();
    expect(view.container.querySelector('[data-session-split-pane="worker-incoming"]')).toBeTruthy();
    expect(acknowledgeSessionAttention).not.toHaveBeenCalled();
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(acknowledgeSessionAttention).toHaveBeenCalledExactlyOnceWith(incoming.id, attention("done", 18n).attentionCursor);
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1600);
    await act(async () => { window.dispatchEvent(new Event("resize")); });
    expect(acknowledgeSessionAttention).toHaveBeenLastCalledWith(local.id, attention("done", 12n).attentionCursor);
    await view.render(fixture([{ ...local, attention: attention("awaiting", 19n) }, { ...incoming, attention: attention("error", 20n) }]));
    await view.render(fixture([{ ...local, attention: { ...attention("done", 21n), manualUnread: true } },
      { ...incoming, attention: attention("awaiting", 22n) }]));
    expect(acknowledgeSessionAttention).toHaveBeenCalledTimes(2);
  });

  it("waits for the reconnected pane history and ignores both late replies from the previous connection", async () => {
    const first = deferred<Awaited<ReturnType<AppController["loadSessionTimelinePage"]>>>();
    const next = deferred<Awaited<ReturnType<AppController["loadSessionTimelinePage"]>>>();
    let page = first;
    const loadSessionTimelinePage = vi.fn(() => page.promise);
    const acknowledgeSessionAttention = vi.fn(async () => undefined);
    const tasks = [{ ...local, attention: attention("done", 12n) }, { ...incoming, attention: attention("done", 18n) }];
    const view = renderApp(fixture(tasks), { acknowledgeSessionAttention, loadSessionTimelinePage });
    await view.render();
    expect(loadSessionTimelinePage).toHaveBeenCalledTimes(2);
    page = next;
    await view.render(fixture(tasks, 2));
    await act(async () => { first.resolve({ items: [] }); });
    expect(acknowledgeSessionAttention).not.toHaveBeenCalled();
    expect(loadSessionTimelinePage).toHaveBeenCalledTimes(4);
    await act(async () => { next.resolve({ items: [] }); });
    expect(acknowledgeSessionAttention).toHaveBeenCalledWith(local.id, tasks[0]!.attention.attentionCursor);
    expect(acknowledgeSessionAttention).toHaveBeenCalledWith(incoming.id, tasks[1]!.attention.attentionCursor);
    expect(acknowledgeSessionAttention).toHaveBeenCalledTimes(2);
  });

  it("retries transport failures only for the visible current cursor and never retries a conflict", async () => {
    vi.useFakeTimers();
    const acknowledgeSessionAttention = vi.fn(async () => undefined).mockRejectedValueOnce(new Error("network"))
      .mockRejectedValueOnce({ code: "revision_conflict" }).mockRejectedValueOnce(new Error("network"));
    const view = renderApp(fixture([local, { ...incoming, attention: attention("done", 18n) }]), { acknowledgeSessionAttention });
    await view.render();
    expect(acknowledgeSessionAttention).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(acknowledgeSessionAttention).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(acknowledgeSessionAttention).toHaveBeenCalledTimes(2);
    await view.render(fixture([local, { ...incoming, attention: attention("done", 20n) }]));
    expect(acknowledgeSessionAttention).toHaveBeenCalledTimes(3);
    await act(async () => { window.dispatchEvent(new Event("blur")); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(acknowledgeSessionAttention).toHaveBeenCalledTimes(3);
  });

  it("keeps background or shared views and absent capabilities from sending Worker receipts", async () => {
    const acknowledgeSessionAttention = vi.fn(async () => undefined);
    const tasks = [{ ...local, attention: attention("done", 26n) }, { ...incoming, attention: attention("done", 27n) }];
    const state = fixture(tasks);
    const view = renderApp({ ...state, snapshot: { ...state.snapshot, backends: [] } }, { acknowledgeSessionAttention });
    await view.render();
    await view.render({ ...state, taskSource: { kind: "joined", homeProfileId: "home", homeServerId: "server",
      homeOrigin: "https://home.invalid", joinId: "join", remoteServerId: "worker-attention", shareId: "share",
      memberId: "member", sessionId: local.id, generation: 1n, memberGeneration: 1n } });
    await view.render({ ...state, connectionState: "offline" });
    expect(acknowledgeSessionAttention).not.toHaveBeenCalled();
    await view.render(fixture(tasks, 2));
    expect(acknowledgeSessionAttention).toHaveBeenCalledTimes(2);
  });

  it("requires the replacement runtime to supply its own transcript and keeps failures unread", async () => {
    const old = deferred<Awaited<ReturnType<AppController["loadSessionTimelinePage"]>>>();
    const next = deferred<Awaited<ReturnType<AppController["loadSessionTimelinePage"]>>>();
    let peer = old;
    const loadSessionTimelinePage = vi.fn<AppController["loadSessionTimelinePage"]>(
      async id => id === incoming.id ? peer.promise : { items: [] });
    const acknowledgeSessionAttention = vi.fn(async () => undefined);
    const done = { ...incoming, attention: attention("done", 21n) };
    const view = renderApp(fixture([local, done]), { acknowledgeSessionAttention, loadSessionTimelinePage });
    await view.render();
    peer = next;
    await view.render(fixture([local, { ...done, generation: 4n }]));
    await act(async () => { old.resolve({ items: [] }); });
    expect(acknowledgeSessionAttention).not.toHaveBeenCalled();
    await act(async () => { next.reject(new Error("not available")); });
    expect(acknowledgeSessionAttention).not.toHaveBeenCalled();
    expect(loadSessionTimelinePage.mock.calls.filter(([id]) => id === incoming.id)).toHaveLength(2);
  });

  it("selects only ordinary active tasks on an implicit task route and preserves explicit history", async () => {
    writeSessionSplitLayout("worker-attention", {});
    const released = { ...incoming, pinned: true, pairedWorkerOrigin: { ...incoming.pairedWorkerOrigin, released: true } };
    const state = fixture([released, { ...local, pinned: true }, session("ordinary")]);
    const view = renderApp({ ...state, route: { kind: "session" } });
    await view.render();
    expect(view.container.querySelector('[data-session-split-pane="ordinary"]')).toBeTruthy();
    await view.render({ ...state, route: { kind: "session", sessionId: released.id } });
    expect(view.container.querySelector('[data-session-split-pane="worker-incoming"]')).toBeTruthy();
  });
});

describe("Desktop system handoff App boundary", () => {
  it("releases the palette before pinning the original split task once and rejects a different focused pane", async () => {
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1_000);
    const { state, press } = taskWindowShortcutFixture();
    const [a, b] = state.snapshot.sessions;
    const profile = state.activeProfile!;
    const locks: boolean[] = [];
    const pinSession = vi.fn(async () => { locks.push(document.body.classList.contains("modal-open")); });
    writeSessionSplitLayout(profile.serverId, addSessionSplit({}, b!.id, a!.id, "right"));
    const view = renderApp(state, { pinSession });
    try {
      await view.render();
      const focus = (id: string) => act(async () => {
        view.container.querySelector<HTMLElement>(`[data-session-split-pane="${id}"]`)!
          .dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      });
      await focus(b!.id);
      const trigger = view.container.querySelector<HTMLElement>(".skip-link")!;
      const showPin = async () => {
        trigger.focus();
        await act(async () => { expect(press(trigger, { code: "KeyP", key: "P" })).toBe(true); });
        const row = document.querySelector<HTMLButtonElement>('[data-command-id="toggle-task-pin"]')!;
        expect(row.disabled).toBe(false);
        return row;
      };
      const row = await showPin();
      await act(async () => { row.click(); row.click(); });
      expect(pinSession).toHaveBeenCalledExactlyOnceWith(b!.id, !b!.pinned);
      expect(locks).toEqual([false]);
      const stale = await showPin();
      await focus(a!.id);
      await act(async () => { stale.click(); });
      expect(pinSession).toHaveBeenCalledTimes(1);
    } finally {
      await view.dispose();
      writeSessionSplitLayout(profile.serverId, {});
    }
  });

  it("uses open task in new window on focused split B while the route stays on A, including from the palette", async () => {
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1_000);
    const { state, open, press } = taskWindowShortcutFixture();
    const [a, b] = state.snapshot.sessions;
    const profile = state.activeProfile!;
    const navigate = vi.fn();
    writeSessionSplitLayout(profile.serverId, addSessionSplit({}, b!.id, a!.id, "right"));
    const view = renderApp(state, { navigate });
    const command = () => document.querySelector<HTMLButtonElement>('[data-command-id="open-task-new-window"]');
    try {
      await view.render();
      const pane = view.container.querySelector<HTMLElement>('[data-session-split-pane="task-b"]')!;
      await act(async () => { pane.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); });
      expect(pane.classList.contains("is-focused")).toBe(true);
      const trigger = view.container.querySelector<HTMLElement>(".skip-link")!;
      trigger.focus();
      await act(async () => {
        expect(press(view.container.querySelector<HTMLInputElement>("#conversation-search-input")!)).toBe(false);
        expect(press(trigger, { repeat: true })).toBe(false);
        expect(press(trigger)).toBe(true);
      });
      const target = { profileId: profile.id, sessionId: b!.id };
      expect(open).toHaveBeenCalledExactlyOnceWith(target);
      const showCommands = async () => {
        trigger.focus();
        await act(async () => { expect(press(trigger, { code: "KeyP", key: "P" })).toBe(true); });
        expect(command()?.disabled).toBe(false);
      };
      await showCommands();
      const row = command()!;
      expect([...row.querySelectorAll("kbd")].map(node => node.textContent)).toEqual(["Ctrl", "Shift", "G"]);
      await act(async () => { expect(press(row)).toBe(false); row.click(); row.click(); });
      expect(open.mock.calls).toEqual([[target], [target]]);
      await showCommands();
      const stale = command()!;
      await view.render({ ...state, snapshot: { ...state.snapshot, sessions: [a!, { ...b!, generation: 9n }] } });
      expect(command()?.disabled).toBe(true);
      await act(async () => stale.click());
      await view.render({ ...state, connectionGeneration: 2 });
      expect(command()).toBeNull();
      expect(open).toHaveBeenCalledTimes(2);
      expect(navigate).not.toHaveBeenCalled();
    } finally {
      await view.dispose();
      writeSessionSplitLayout(profile.serverId, {});
    }
  });

  it("uses copy task link on focused split B without a session-window grant, and never reports a failed write as success", async () => {
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1_000);
    const { state, open, press } = taskWindowShortcutFixture("copy-session-link");
    const clipboard = taskLinkClipboard();
    const [a, b] = state.snapshot.sessions;
    const profile = state.activeProfile!;
    const navigate = vi.fn();
    writeSessionSplitLayout(profile.serverId, addSessionSplit({}, b!.id, a!.id, "right"));
    const view = renderApp(state, { navigate });
    const command = () => document.querySelector<HTMLButtonElement>('[data-command-id="copy-session-link"]');
    const notice = () => view.container.querySelector(".app-banners .offline-banner")?.textContent;
    try {
      await view.render();
      const pane = view.container.querySelector<HTMLElement>('[data-session-split-pane="task-b"]')!;
      await act(async () => { pane.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); });
      const trigger = view.container.querySelector<HTMLElement>(".skip-link")!;
      const showCommands = async () => {
        trigger.focus();
        await act(async () => { expect(press(trigger, { code: "KeyP", key: "P" })).toBe(true); });
        expect(command()?.disabled).toBe(false);
        expect(document.querySelector('[data-command-id="open-task-new-window"]')).toBeNull();
      };
      await showCommands();
      const row = command()!;
      await act(async () => { row.click(); row.click(); });
      const link = "joko://task/task-b?server=task-window-shortcut-test";
      expect(clipboard.writeText).toHaveBeenCalledExactlyOnceWith(link);
      expect(notice()).toContain("Task link copied.");

      const delayed = deferred<void>();
      clipboard.writeText.mockReturnValueOnce(delayed.promise).mockRejectedValueOnce(new Error("Clipboard denied"));
      trigger.focus();
      await act(async () => {
        expect(press(view.container.querySelector<HTMLInputElement>("#conversation-search-input")!)).toBe(false);
        expect(press(trigger)).toBe(true);
        expect(press(trigger)).toBe(true);
      });
      expect(notice()).toContain("Could not copy the task link.");
      await act(async () => delayed.resolve());
      expect(notice()).toContain("Could not copy the task link.");
      await showCommands();
      const stale = command()!;
      await view.render({ ...state, snapshot: { ...state.snapshot, sessions: [a!, { ...b!, generation: 9n }] } });
      expect(command()?.disabled).toBe(true);
      await act(async () => stale.click());
      expect(clipboard.writeText.mock.calls).toEqual([[link], [link], [link]]);
      expect(clipboard.read).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
      expect(navigate).not.toHaveBeenCalled();
    } finally {
      clipboard.restore();
      await view.dispose();
      writeSessionSplitLayout(profile.serverId, {});
    }
  });

  it("keeps copy task link on the Desktop grant and reports an unavailable clipboard", async () => {
    const { state, press } = taskWindowShortcutFixture("copy-session-link");
    const clipboard = taskLinkClipboard();
    const view = renderApp(state);
    try {
      await view.render();
      const trigger = view.container.querySelector<HTMLElement>(".skip-link")!;
      trigger.focus();
      await act(async () => { expect(press(trigger, { code: "KeyP", key: "P" })).toBe(true); });
      const row = document.querySelector<HTMLButtonElement>('[data-command-id="copy-session-link"]')!;
      const desktop = window.jokoDesktop;
      Object.defineProperty(window, "jokoDesktop", { configurable: true, value: { ...desktop, capabilities: [] } });
      await act(async () => row.click());
      expect(clipboard.writeText).not.toHaveBeenCalled();
      Object.defineProperty(window, "jokoDesktop", { configurable: true, value: desktop });
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText: clipboard.read } });
      await view.render({ ...state });
      trigger.focus();
      await act(async () => { expect(press(trigger)).toBe(true); });
      expect(view.container.querySelector(".app-banners .offline-banner")?.textContent).toContain("Could not copy the task link.");
      expect(clipboard.read).not.toHaveBeenCalled();
    } finally { clipboard.restore(); }
  });

  it("uses rename task on focused split B only after explicit Save, without changing route A", async () => {
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1_000);
    const { state, open, press } = taskWindowShortcutFixture("rename-task");
    const [a, b] = state.snapshot.sessions;
    const profile = state.activeProfile!;
    const renameSession = vi.fn<AppController["renameSession"]>().mockResolvedValue(undefined);
    const navigate = vi.fn();
    writeSessionSplitLayout(profile.serverId, addSessionSplit({}, b!.id, a!.id, "right"));
    const view = renderApp(state, { navigate, renameSession });
    const editor = () => document.querySelector<HTMLInputElement>(".rename-session input");
    try {
      await view.render();
      const pane = view.container.querySelector<HTMLElement>('[data-session-split-pane="task-b"]')!;
      await act(async () => { pane.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); });
      const trigger = view.container.querySelector<HTMLElement>(".skip-link")!;
      trigger.focus();
      await act(async () => { expect(press(trigger, { code: "KeyP", key: "P" })).toBe(true); });
      const command = document.querySelector<HTMLButtonElement>('[data-command-id="rename-task"]')!;
      expect(command.disabled).toBe(false);
      await act(async () => command.click());
      expect(editor()?.value).toBe(b!.name);
      expect(renameSession).not.toHaveBeenCalled();
      await act(async () => {
        expect(press(editor()!)).toBe(false);
        editor()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      });
      expect(editor()).toBeNull();
      expect(renameSession).not.toHaveBeenCalled();

      trigger.focus();
      await act(async () => { expect(press(trigger)).toBe(true); });
      expect(editor()?.value).toBe(b!.name);
      const form = await editTaskTitle("  Focused title  ");
      await view.render({ ...state, snapshot: { ...state.snapshot, revision: state.snapshot.revision + 1n } });
      expect(editor()?.value).toBe("  Focused title  ");
      expect(renameSession).not.toHaveBeenCalled();
      await act(async () => { form.requestSubmit(); form.requestSubmit(); });
      expect(renameSession).toHaveBeenCalledExactlyOnceWith(b!.id, "Focused title");
      expect(editor()).toBeNull();
      expect(open).not.toHaveBeenCalled();
      expect(navigate).not.toHaveBeenCalled();
    } finally {
      await view.dispose();
      writeSessionSplitLayout(profile.serverId, {});
    }
  });

  it("retires rename task on generation or access change and checks a pending handoff again at Save", async () => {
    const { state, press } = taskWindowShortcutFixture("rename-task");
    const renameSession = vi.fn<AppController["renameSession"]>().mockResolvedValue(undefined);
    let handoff = false;
    const view = renderApp(state, { renameSession, isMachineRouteHandoffPending: () => handoff });
    const begin = async () => {
      await view.render();
      expect(document.querySelector(".rename-session")).toBeNull();
      const trigger = view.container.querySelector<HTMLElement>(".skip-link")!;
      trigger.focus();
      await act(async () => { expect(press(trigger)).toBe(true); });
      return editTaskTitle("Must not be applied");
    };
    await begin();
    await view.render({ ...state, snapshot: { ...state.snapshot, sessions: [{ ...state.snapshot.sessions[0]!, generation: 9n }] } });
    expect(document.querySelector(".rename-session")).toBeNull();
    await begin();
    await view.render({ ...state, sessionAccess: { role: "guest", editableQueueItemIds: new Set<string>() } });
    expect(document.querySelector(".rename-session")).toBeNull();
    const form = await begin();
    handoff = true;
    await act(async () => form.requestSubmit());
    expect(document.querySelector(".rename-session")).toBeNull();
    expect(renameSession).not.toHaveBeenCalled();
  });

  it("uses focus composer on split B only, after the palette releases its lock, and never retargets A", async ({ onTestFinished }) => {
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1_000);
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(window, "scrollBy").mockImplementation(() => undefined);
    // The mounted TipTap editor needs Range geometry for its focus scroll. jsdom provides none.
    for (const [key, value] of Object.entries({
      getClientRects: () => [new DOMRect(0, 0, 1, 16)],
      getBoundingClientRect: () => new DOMRect(0, 0, 1, 16)
    })) {
      const previous = Object.getOwnPropertyDescriptor(Range.prototype, key);
      Object.defineProperty(Range.prototype, key, { configurable: true, value });
      onTestFinished(() => {
        if (previous) Object.defineProperty(Range.prototype, key, previous);
        else Reflect.deleteProperty(Range.prototype, key);
      });
    }
    const { state, open, press } = taskWindowShortcutFixture("focus-composer");
    const [a, b] = state.snapshot.sessions;
    const profile = state.activeProfile!;
    const navigate = vi.fn();
    const defaults = { ...state, preferences: { ...state.preferences, appShortcutOverrides: {} } };
    const chord = { code: "KeyJ", key: "j", shiftKey: false };
    writeSessionSplitLayout(profile.serverId, addSessionSplit({}, b!.id, a!.id, "right"));
    const roster = deferred<Awaited<ReturnType<AppController["listPartners"]>>>();
    const view = renderApp(defaults, { navigate, listPartners: () => roster.promise,
      readDraftSnapshot: async () => ({ revision: 0 }), saveDraft: vi.fn(async () => undefined) });
    try {
      await view.render();
      const pane = view.container.querySelector<HTMLElement>('[data-session-split-pane="task-b"]')!;
      const editor = pane.querySelector<HTMLElement>(".composer-rich-editor__content")!;
      const trigger = view.container.querySelector<HTMLElement>(".skip-link")!;
      const terminal = view.container.appendChild(document.createElement("div"));
      terminal.className = "xterm";
      const locks: boolean[] = [];
      editor.addEventListener("focus", () => locks.push(document.body.classList.contains("modal-open")));
      await act(async () => { pane.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); });
      trigger.focus();
      // Neither pane owns an enabled composer until its task identity is confirmed.
      await act(async () => { expect(press(trigger, chord)).toBe(false); });
      expect(document.activeElement).toBe(trigger);
      await act(async () => roster.resolve({ partners: [], directory: { revision: 1n, activeCount: 0, archivedCount: 0,
        errorCount: 0, updatedAt: 1, templates: [] } }));
      expect(editor.getAttribute("contenteditable")).toBe("true");
      await act(async () => {
        expect(press(terminal, chord)).toBe(false);
        expect(press(view.container.querySelector<HTMLInputElement>("#conversation-search-input")!, chord)).toBe(false);
        expect(press(trigger, { ...chord, isComposing: true })).toBe(false);
        expect(press(trigger, { ...chord, repeat: true })).toBe(false);
        expect(press(trigger, chord)).toBe(true);
        expect(document.activeElement).toBe(editor);
        expect(press(editor, chord)).toBe(false);
      });
      const showCommand = async () => {
        trigger.focus();
        await act(async () => { expect(press(trigger, { code: "KeyP", key: "P" })).toBe(true); });
        const row = document.querySelector<HTMLButtonElement>('[data-command-id="focus-composer"]')!;
        expect(row.disabled).toBe(false);
        return row;
      };
      const row = await showCommand();
      await act(async () => { expect(press(row, chord)).toBe(false); row.click(); row.click(); });
      expect(document.activeElement).toBe(editor);
      expect(locks).toEqual([false, false]);

      const stale = await showCommand();
      const other = view.container.querySelector<HTMLElement>('[data-session-split-pane="task-a"]')!;
      await act(async () => { other.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); });
      await act(async () => stale.click());
      expect(document.activeElement).toBe(trigger);
      expect(locks).toHaveLength(2);
      await view.render(state);
      await act(async () => {
        expect(press(trigger, chord)).toBe(false);
        expect(press(trigger)).toBe(true);
      });
      expect(document.activeElement?.closest("[data-session-split-pane]")).toBe(other);
      expect(open).not.toHaveBeenCalled();
      expect(navigate).not.toHaveBeenCalled();
    } finally {
      await view.dispose();
      writeSessionSplitLayout(profile.serverId, {});
    }
  });

  it.each([
    { action: "focus composer", id: "focus-composer" },
    { action: "rename task", id: "rename-task" },
    { action: "open task in new window", id: "open-task-new-window" },
    { action: "copy task link", id: "copy-session-link" }
  ] as const)("does not $action from a guest, provisional draft, cached state or auxiliary window", async ({ id }) => {
    const { state, open, press } = taskWindowShortcutFixture(id);
    const clipboard = taskLinkClipboard();
    const profile = state.activeProfile!;
    const fallback = vi.spyOn(window, "open").mockReturnValue(null);
    const view = renderApp(state);
    const attempt = async (next: ControllerState) => {
      await view.render(next);
      const trigger = view.container.querySelector<HTMLElement>(".skip-link")!;
      trigger.focus();
      await act(async () => { expect(press(trigger)).toBe(false); });
    };
    const previousUrl = window.location.href;
    try {
      await attempt({ ...state, sessionAccess: { role: "guest", editableQueueItemIds: new Set<string>() } });
      await attempt({ ...state, snapshot: { ...state.snapshot, sessions: [{ ...state.snapshot.sessions[0]!, provisionalDraftId: "draft" }] } });
      await attempt({ ...state, machineRouteHandoffPending: true });
      await attempt({ ...state, snapshot: { ...state.snapshot, generation: 0n } });
      await attempt({ ...state, machineCaches: [machineCacheFromSnapshot(profile, state.snapshot)],
        machinePresenceByProfile: { [profile.id]: "offline" } });
      await attempt({ ...state, preferences: { ...state.preferences, appShortcutOverrides: { [id]: null } } });
      window.history.replaceState(null, "", "?sessionWindow=1&bootSession=task-a#/tasks/task-a");
      await attempt(state);
      window.history.replaceState(null, "", previousUrl);
      if (id === "rename-task" || id === "focus-composer") Reflect.deleteProperty(window, "jokoDesktop");
      else Object.defineProperty(window, "jokoDesktop", { configurable: true, value: {
        ...window.jokoDesktop, capabilities: [id === "copy-session-link" ? "session.windows" : "navigation.deepLinks"]
      } });
      await attempt(state);
      expect(document.querySelector(".rename-session")).toBeNull();
      expect(open).not.toHaveBeenCalled();
      expect(fallback).not.toHaveBeenCalled();
      expect(clipboard.writeText).not.toHaveBeenCalled();
      expect(clipboard.read).not.toHaveBeenCalled();
    } finally {
      window.history.replaceState(null, "", previousUrl);
      clipboard.restore();
    }
  });

  it("uses the current task Inspector shortcut and command without stealing editor, browser or modal keys", async () => {
    Object.defineProperty(window, "jokoDesktop", { configurable: true, value: desktopDeepLinkApi(vi.fn(), async () => true) });
    const state = connectedState({ route: { kind: "session", sessionId: "current" }, sessions: [session("current")] });
    const initial = { ...state, preferences: { ...state.preferences, inspectorOpen: false } };
    const setInspectorOpen = vi.fn(async (_open: boolean) => undefined);
    const app = renderApp(initial, { setInspectorOpen });
    await app.render();
    const trigger = app.container.querySelector<HTMLElement>(".skip-link")!;
    const press = (code: string, target: HTMLElement = trigger, extra: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", { code, key: code.slice(-1), bubbles: true, cancelable: true,
        ctrlKey: true, shiftKey: true, ...extra });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };
    trigger.focus();
    const browser = app.container.appendChild(document.createElement("div"));
    browser.className = "browser-canvas";
    await act(async () => {
      expect(press("KeyB", browser)).toBe(false);
      expect(press("KeyB", app.container.querySelector<HTMLInputElement>("#conversation-search-input")!)).toBe(false);
      expect(press("KeyB", trigger, { isComposing: true })).toBe(false);
      expect(press("KeyB", trigger, { repeat: true })).toBe(false);
    });
    browser.remove();
    expect(setInspectorOpen).not.toHaveBeenCalled();
    await act(async () => { expect(press("KeyB")).toBe(true); });
    expect(setInspectorOpen).toHaveBeenCalledExactlyOnceWith(true);
    trigger.focus();
    await act(async () => { expect(press("KeyP")).toBe(true); });
    const command = document.querySelector<HTMLButtonElement>('[data-command-id="toggle-right-sidebar"]')!;
    expect(command.disabled).toBe(false);
    expect([...command.querySelectorAll("kbd")].map(node => node.textContent)).toEqual(["Ctrl", "Shift", "B"]);
    await act(async () => {
      expect(press("KeyB", command)).toBe(false);
      command.click();
    });
    expect(setInspectorOpen.mock.calls).toEqual([[true], [true]]);

    await app.render({ ...initial, preferences: { ...initial.preferences, inspectorOpen: true,
      appShortcutOverrides: { "toggle-right-sidebar": { code: "KeyG", ctrl: true, shift: true, alt: false, meta: false } } } });
    trigger.focus();
    await act(async () => {
      expect(press("KeyB")).toBe(false);
      expect(press("KeyG")).toBe(true);
    });
    expect(setInspectorOpen).toHaveBeenLastCalledWith(false);
    await app.render({ ...initial, preferences: { ...initial.preferences, appShortcutOverrides: { "toggle-right-sidebar": null } } });
    trigger.focus();
    await act(async () => { expect(press("KeyB")).toBe(false); });
    await app.render({ ...initial, route: { kind: "session", sessionId: "missing" } });
    await act(async () => { expect(press("KeyB", document.body)).toBe(false); });
    expect(setInspectorOpen).toHaveBeenCalledTimes(3);
  });

  it("accepts only passive macOS session history swipes with native two-finger phases and a free horizontal axis", async () => {
    let phase!: (value: "begin" | "cancel" | "end") => void;
    const unsubscribe = vi.fn();
    Object.defineProperty(window, "jokoDesktop", { configurable: true, value: {
      ...desktopDeepLinkApi(vi.fn(), async () => true), platform: "darwin",
      capabilities: ["navigation.deepLinks", "navigation.sessionSwipe"],
      sessionSwipe: { onPhase(listener: typeof phase) { phase = listener; return unsubscribe; } }
    } });
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const sessions = [session("task-a"), session("task-b")];
    const at = (sessionId: string) => connectedState({ route: { kind: "session", sessionId }, sessions });
    const navigate = vi.fn<AppController["navigate"]>();
    const app = renderApp(at("task-a"), { navigate });
    await app.render();
    await app.render(at("task-b"));
    const unfocusEditor = () => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); };
    unfocusEditor();
    navigate.mockClear();
    let now = 100;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const wheel = (extra: WheelEventInit = {}, target: HTMLElement = document.body, count = 4) => {
      for (let i = 0; i < count; i++) {
        const event = new WheelEvent("wheel", { deltaX: -26, bubbles: true, cancelable: true, ...extra });
        expect(target.dispatchEvent(event)).toBe(true);
        now += 16;
      }
    };
    wheel(); phase("end");
    for (const options of [{ ctrlKey: true }, { shiftKey: true }, { deltaMode: 1 }, { deltaY: 24 }, { deltaX: -20 }]) {
      phase("begin"); wheel(options); phase("end");
    }
    phase("begin"); wheel({ deltaX: -55 }, document.body, 3); phase("end");
    phase("begin"); wheel(); phase("cancel"); phase("end");
    phase("begin"); wheel(); window.dispatchEvent(new KeyboardEvent("keydown", { key: "F19", metaKey: true })); phase("end");
    phase("begin"); wheel(); window.dispatchEvent(new Event("blur")); phase("end");
    for (const type of ["copy", "cut", "paste", "compositionstart", "visibilitychange"]) {
      phase("begin"); wheel();
      expect(document.dispatchEvent(new Event(type, { bubbles: true, cancelable: true }))).toBe(true);
      phase("end");
    }
    const overlay = document.body.appendChild(document.createElement("div"));
    overlay.setAttribute("data-joko-trackpad", "contacts");
    phase("begin"); wheel({}, overlay); phase("end");
    overlay.removeAttribute("data-joko-trackpad");
    overlay.style.overflowX = "auto";
    Object.defineProperty(overlay, "scrollWidth", { value: 500 });
    phase("begin"); wheel({}, overlay); phase("end");
    overlay.remove();
    const frame = document.body.appendChild(document.createElement("iframe"));
    phase("begin"); wheel({}, frame); phase("end");
    frame.remove();
    expect(navigate).not.toHaveBeenCalled();

    await act(async () => { phase("begin"); wheel(); expect(navigate).not.toHaveBeenCalled(); phase("end"); wheel(); phase("end"); });
    expect(navigate).toHaveBeenCalledExactlyOnceWith(at("task-a").route);
    await app.render(at("task-a"));
    unfocusEditor();
    await act(async () => { phase("begin"); wheel({ deltaX: 26 }); phase("end"); });
    expect(navigate).toHaveBeenLastCalledWith(at("task-b").route);
    const retired = phase;
    phase("begin"); wheel({ deltaX: 26 });
    await app.render({ ...at("task-a"), connectionGeneration: 2 });
    expect(unsubscribe).toHaveBeenCalledOnce();
    retired("end");
    expect(navigate).toHaveBeenCalledTimes(2);
  });

  it.each(["reverse", "early command", "late command", "hidden"])(
    "keeps session history side buttons paired across mixed input (%s)", async mode => {
      let native!: (direction: -1 | 1) => void;
      Object.defineProperty(window, "jokoDesktop", { configurable: true, value: {
        ...desktopDeepLinkApi(vi.fn(), async () => true), capabilities: ["navigation.sessionHistory"],
        sessionHistory: { onNavigate(listener: typeof native) { native = listener; return () => {}; } }
      } });
      vi.spyOn(document, "hasFocus").mockReturnValue(true);
      vi.spyOn(document, "hidden", "get").mockReturnValue(false);
      const sessions = [session("first"), session("middle"), session("last")];
      const at = (sessionId: string) => connectedState({ route: { kind: "session", sessionId }, sessions });
      const navigate = vi.fn<AppController["navigate"]>(), app = renderApp(at("first"), { navigate });
      const show = async (id: string) => {
        await app.render(at(id));
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      };
      await app.render(); await show("middle"); await show("last");
      navigate.mockClear();
      const clock = vi.spyOn(performance, "now").mockReturnValue(100);
      const mouse = (type: string, button = 3) =>
        document.body.dispatchEvent(new MouseEvent(type, { button, bubbles: true, cancelable: true }));
      await act(async () => {
        mouse("mousedown");
        if (mode === "early command") native(-1);
        if (mode === "hidden") document.dispatchEvent(new Event("visibilitychange"));
        mouse("mouseup");
      });
      if (mode === "hidden") { expect(navigate).not.toHaveBeenCalled(); return; }
      expect(navigate).toHaveBeenCalledExactlyOnceWith(at("middle").route);
      await show("middle");
      clock.mockReturnValue(140);
      const button = mode === "reverse" ? 4 : 3;
      await act(async () => {
        mouse("mousedown", button);
        if (mode === "late command") native(-1);
        mouse("mouseup", button);
      });
      expect(navigate).toHaveBeenCalledTimes(2);
      const destination = mode === "reverse" ? "last" : "first";
      expect(navigate).toHaveBeenLastCalledWith(at(destination).route);
      await show(destination);
      if (mode === "reverse") {
        clock.mockReturnValue(170);
        await act(async () => native(-1));
        expect(navigate).toHaveBeenCalledTimes(2);
      }
    });

  it("routes session history side buttons, browser keys and native commands through the same task cursor", async () => {
    let native!: (direction: -1 | 1) => void;
    const unsubscribe = vi.fn();
    const sessionHistory = {
      onNavigate(listener: typeof native) { native = listener; return unsubscribe; }
    };
    Object.defineProperty(window, "jokoDesktop", { configurable: true, value: {
      ...desktopDeepLinkApi(vi.fn(), async () => true),
      capabilities: ["navigation.deepLinks", "navigation.sessionHistory"],
      sessionHistory
    } });
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const sessions = [session("task-a"), session("task-b"), session("task-c")];
    const at = (sessionId: string) => connectedState({ route: { kind: "session", sessionId }, sessions });
    const navigate = vi.fn<AppController["navigate"]>();
    const app = renderApp(at("task-a"), { navigate });
    await app.render();
    await app.render(at("task-b"));
    await app.render(at("task-c"));
    const mouse = (type: string, button: number, target: EventTarget = document.body) =>
      target.dispatchEvent(new MouseEvent(type, { button, bubbles: true, cancelable: true }));
    const key = () => document.body.dispatchEvent(new KeyboardEvent("keydown", {
      key: "BrowserBack", bubbles: true, cancelable: true
    }));
    const unfocusEditor = () => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); };
    unfocusEditor();
    navigate.mockClear();
    const clock = vi.spyOn(performance, "now").mockReturnValue(100);
    await act(async () => {
      expect(mouse("mousedown", 1)).toBe(true);
      expect(mouse("mousedown", 3)).toBe(false);
      expect(mouse("mouseup", 3)).toBe(false);
      expect(mouse("auxclick", 3)).toBe(false);
      expect(navigate).toHaveBeenCalledExactlyOnceWith(at("task-b").route);
      native(-1);
      key();
    });
    expect(navigate).toHaveBeenCalledTimes(1);
    await app.render(at("task-b"));
    unfocusEditor();
    // Two back clicks within 120 ms are two visits, not echoes. So are two native forward commands.
    clock.mockReturnValue(125);
    await act(async () => { mouse("mousedown", 3); mouse("mouseup", 3); native(-1); key(); });
    expect(navigate).toHaveBeenCalledTimes(2);
    expect(navigate).toHaveBeenLastCalledWith(at("task-a").route);
    await app.render(at("task-a"));
    unfocusEditor();
    await act(async () => { native(1); });
    expect(navigate).toHaveBeenLastCalledWith(at("task-b").route);
    await app.render(at("task-b"));
    unfocusEditor();
    clock.mockReturnValue(150);
    await act(async () => { native(1); });
    expect(navigate).toHaveBeenLastCalledWith(at("task-c").route);
    clock.mockRestore();
    await app.render(at("task-c"));
    unfocusEditor();
    await act(async () => { expect(key()).toBe(false); });
    expect(navigate).toHaveBeenLastCalledWith(at("task-b").route);
    await app.render(at("task-b"));
    unfocusEditor();
    await act(async () => { mouse("mousedown", 4); mouse("mouseup", 4); });
    expect(navigate).toHaveBeenLastCalledWith(at("task-c").route);

    await app.render(at("task-c"));
    unfocusEditor();
    navigate.mockClear();
    const release = acquireStartupUpdateInteractionBarrier();
    try { native(-1); } finally { release(); }
    const frame = app.container.appendChild(document.createElement("iframe"));
    frame.focus();
    native(-1);
    expect(mouse("mousedown", 3, frame)).toBe(true);
    frame.remove();
    mouse("mousedown", 3);
    window.dispatchEvent(new Event("blur"));
    mouse("mouseup", 3);
    expect(navigate).not.toHaveBeenCalled();
    const retired = native;
    await app.render({ ...at("task-c"), connectionGeneration: 2 });
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    retired(-1);
    native(-1);
    expect(navigate).not.toHaveBeenCalled();
  });

  it.each([false, true])("opens a cold offline inbox and persists only actions from its saved device and task (subscribed=%s)", async subscribed => {
    const known = connectedState({ route: { kind: "session" }, sessions: [{ ...session("cold", { ...attention("done", 4n), updatedAt: 125 }), inboxSnoozeAllowed: true,
      updatedAt: 100, lastUserInputAt: 90 }], schedules: subscribed
      ? [{ ...schedule(scheduleRun("scheduled", "completed", { sessionId: "cold", finishedAt: 150 }), "Inbox schedule"), sessionMode: "bound", sessionId: "cold" }] : [] });
    const profile = known.activeProfile!;
    const saved = machineCacheFromSnapshot(profile, { ...known.snapshot, generation: 1n });
    const cache = normalizeMachineCache(JSON.parse(JSON.stringify(saved,
      (key, value: unknown) => !subscribed && key === "unreadActivityAt" ? undefined : value)))!;
    const initial: ControllerState = { ...known, snapshot: emptySnapshot(), connectionState: "offline", machineCaches: [cache] };
    const owner = offlineInboxOwner(profile.id, profile.id, profile.serverId, profile.deviceId)!;
    const journal = new OfflineInboxJournal(localStorage, owner);
    const navigate = vi.fn(), transport = vi.fn();
    const oldLocks = Object.getOwnPropertyDescriptor(navigator, "locks");
    Object.defineProperty(navigator, "locks", { configurable: true, value: { request: (_key: string, write: () => Promise<void>) => write() } });
    const app = renderApp(initial, { navigate, offlineInboxOperation: transport });
    const button = (pattern: RegExp) => [...app.container.querySelectorAll("button")].find(node => pattern.test(node.textContent ?? ""));
    try {
      await app.render();
      expect(button(/inbox/i)).toBeDefined();
      await act(async () => button(/inbox/i)!.click());
      expect(navigate).toHaveBeenCalledWith({ kind: "taskInbox" });
      const opened = { ...initial, route: { kind: "taskInbox" as const } };
      await app.render(opened);
      const ready = async () => { await act(async () => { await import("./components/TaskInboxPage.js"); }); };
      await ready();
      expect(app.container.textContent).toContain("Task cold");
      await act(async () => button(/^done$/i)!.click());
      const [entry] = await journal.list();
      expect(entry).toMatchObject({ sessionId: "cold", targetId: "target", backendId: "backend", generation: "3",
        activityAt: subscribed ? 150 : 100, userInputAt: 90, choice: "complete", sent: false });
      await app.render({ ...opened, activeProfile: { ...profile, deviceId: "replacement" } });
      expect(app.container.textContent).not.toContain("Task cold");
      await app.render({ ...opened, machinePresenceByProfile: { [profile.id]: "accessDenied" } });
      expect(app.container.textContent).not.toContain("Task cold");
      await app.render({ ...opened, machineCaches: [{ ...cache, deviceId: undefined }] });
      expect(button(/inbox/i)).toBeUndefined();
      await app.render(opened);
      await ready();
      await act(async () => button(/^cancel$/i)!.click());
      expect(await journal.list()).toEqual([]);
      expect(transport).not.toHaveBeenCalled();
    } finally {
      if (oldLocks) Object.defineProperty(navigator, "locks", oldLocks); else Reflect.deleteProperty(navigator, "locks");
      localStorage.removeItem(journal.key);
    }
  });
  it.each(["pinned", "subscribed"] as const)("marks a %s inbox task read through its last observed reminder", async source => {
    const original = source === "pinned" ? attention("error", 11n) : undefined;
    const task = { ...session("retained", original), inboxSnoozeAllowed: true, pinned: source === "pinned" };
    const newer = { ...session("newer"), inboxSnoozeAllowed: true, updatedAt: task.updatedAt + 1 };
    const history = [scheduleRun("observed", "completed", { sessionId: task.id, finishedAt: 20 }),
      scheduleRun("other", "failed", { sessionId: "another-task", finishedAt: 90 }),
      scheduleRun("read", "completed", { sessionId: task.id, finishedAt: 60, readAt: 80 })];
    const state = connectedState({ route: { kind: "taskInbox" }, sessions: [task, newer], schedules: source === "subscribed"
      ? [{ ...schedule(history[0]!, "Inbox schedule"), sessionMode: "bound", sessionId: task.id, history }] : [] });
    const completeRetainedInboxTask = vi.fn(async () => {}), archiveSession = vi.fn(async () => {});
    const app = renderApp(state, { completeRetainedInboxTask, archiveSession });
    await app.render();
    await act(async () => { await import("./components/TaskInboxPage.js"); });
    const rows = [...app.container.querySelectorAll(".task-inbox-page li")];
    expect(rows.map(row => row.querySelector(".task-inbox-task")?.textContent)).toEqual([newer.name, task.name]);
    const done = [...rows[1]!.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Done");
    expect(done?.disabled).toBe(false);
    await act(async () => done!.click());
    expect(completeRetainedInboxTask).toHaveBeenCalledExactlyOnceWith(task.id, task.generation, source === "pinned" ? 11 : 20);
    expect(archiveSession).not.toHaveBeenCalled();
    await app.render({ ...state, snapshot: { ...state.snapshot, sessions: [{ ...task, attention: original && { ...original, unread: false } }, newer],
      schedules: state.snapshot.schedules.map(row => ({ ...row, history: row.history.map(run => run.sessionId === task.id ? { ...run, readAt: 21 } : run) })) } });
    const retained = [...app.container.querySelectorAll(".task-inbox-page li")].find(row => row.textContent?.includes(task.name));
    if (source === "pinned") expect(retained).toBeUndefined();
    else expect(retained?.closest("section")?.querySelector("h2")?.textContent).toBe("Working");
  });
  it.each([false, true])("does not display or read a same-ID task from the previous public node (local profile=%s)", async localProfile => {
    const task = session("same-task");
    const loadSessionTimelinePage = vi.fn<AppController["loadSessionTimelinePage"]>(async () => ({ items: [] }));
    const previous = connectedState({ sessions: [task], route: { kind: "session", sessionId: task.id,
      serverId: "original-node", ...(localProfile ? { profileId: "profile-a" } : {}), messageId: "source-message" } });
    const fixture = renderApp(previous, { loadSessionTimelinePage });
    await fixture.render();
    expect(fixture.container.textContent).toContain("Connecting to Joko");
    expect(loadSessionTimelinePage).not.toHaveBeenCalled();
    await fixture.render({ ...previous, error: "The task link's source is unavailable or ambiguous. Select its saved connection." });
    expect(fixture.container.textContent).toContain("source is unavailable or ambiguous");
    expect(loadSessionTimelinePage).not.toHaveBeenCalled();
  });

  it("renders explicit recovery when an ownerless linked task is unavailable", async () => {
    const fixture = renderApp(connectedState({ route: { kind: "session", sessionId: "missing-task" } }));
    await fixture.render();
    expect(fixture.container.textContent).toContain("This linked task is unavailable on the current machine.");
    expect(fixture.container.textContent).toContain("Joko will not guess a destination.");
    await fixture.dispose();
  });

  it("copies and reveals only the project on its original server without opening its latest task", async () => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const base = connectedState({ route: { kind: "session", sessionId: "current" },
      sessions: [session("current"), { ...session("latest"), projectId: "target", updatedAt: 50 }] });
    const state: ControllerState = { ...base, machinePresenceByProfile: { "profile-a": "current" },
      preferences: { ...base.preferences, sidebarOwnerLayouts: withSidebarOwnerLayout({}, "server-a", { collapsedProjectIds: ["target"] }) },
      snapshot: { ...base.snapshot, generation: 1n, targets: [{ id: "target", backendId: "backend", name: "Engine",
        workspaceId: "ws", workspaceName: "project", revision: 1n, trusted: true, pinned: false, archived: false }] } };
    let receive: ((value: JokoDesktopDeepLinkDelivery) => void) | undefined;
    const acknowledge = vi.fn(async () => true);
    const api = desktopDeepLinkApi(listener => { receive = listener; }, acknowledge);
    Object.defineProperty(window, "jokoDesktop", { configurable: true, value: api });
    const clipboard = taskLinkClipboard();
    const navigate = vi.fn(), setSidebarOwnerLayout = vi.fn(async () => undefined);
    const view = renderApp(state, { navigate, setSidebarOwnerLayout });
    try {
      await view.render();
      const header = view.container.querySelector<HTMLElement>('[data-project-header="target"]')!;
      expect(header.getAttribute("aria-expanded")).toBe("false");
      await act(async () => { header.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })); });
      const copy = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(item => item.textContent === "Copy project link");
      expect(copy).toBeDefined();
      await act(async () => { copy!.click(); });
      const link = "joko://project/target?server=server-a";
      expect(clipboard.writeText).toHaveBeenCalledExactlyOnceWith(link);
      const send = async (id: number, address: string) => {
        await act(async () => { receive!(delivery(id, { kind: "projectLink", link: address })); });
        expect(acknowledge).toHaveBeenCalledWith({ documentOccurrence: "document-one", deliveryOccurrence: id });
      };
      await send(1, link.replace("server-a", "another"));
      await send(2, link + "&profile=profile-a");
      await send(3, link.replace("target", "unlisted"));
      expect(setSidebarOwnerLayout).not.toHaveBeenCalled();
      await view.render({ ...state, profiles: [{ ...state.activeProfile!, deviceId: "replacement" }] });
      await send(4, link);
      const duplicate = { ...state, snapshot: { ...state.snapshot, targets: [...state.snapshot.targets, ...state.snapshot.targets] } };
      expect(visibleLinkedProject(duplicate, { projectId: "target", serverId: "server-a" })).toBeUndefined();
      expect(setSidebarOwnerLayout).not.toHaveBeenCalled();
      await view.render(state);
      await send(5, link);
      expect(setSidebarOwnerLayout).toHaveBeenCalledExactlyOnceWith({ collapsedProjectIds: [] });
      expect(document.activeElement).toBe(view.container.querySelector('[data-project-header="target"]'));
      expect(navigate).not.toHaveBeenCalled();
    } finally { clipboard.restore(); await view.dispose(); }
  });

  it("retires a project delivery while leaving the file on the original connection", async () => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const base = connectedState({ route: { kind: "files", sessionId: "current", file: "notes.md" },
      sessions: [{ ...session("current"), projectId: "target" }] });
    const state: ControllerState = { ...base, machinePresenceByProfile: { "profile-a": "current" },
      snapshot: { ...base.snapshot, generation: 1n, targets: [{ id: "target", backendId: "backend", name: "Engine",
        workspaceId: "ws", workspaceName: "project", revision: 1n, trusted: true, pinned: false, archived: false }] } };
    let receive: ((value: JokoDesktopDeepLinkDelivery) => void) | undefined;
    const acknowledge = vi.fn(async () => true);
    const api = desktopDeepLinkApi(listener => { receive = listener; }, acknowledge);
    Object.defineProperty(window, "jokoDesktop", { configurable: true, value: api });
    const navigate = vi.fn<AppController["navigate"]>(), setSidebarOwnerLayout = vi.fn(async () => undefined);
    const view = renderApp(state, { navigate, setSidebarOwnerLayout });
    try {
      await view.render();
      const link = "joko://project/target?server=server-a";
      await act(async () => { receive!(delivery(1, { kind: "projectLink", link })); });
      expect(navigate).toHaveBeenCalledExactlyOnceWith({ kind: "session", sessionId: "current" }, expect.anything());
      const options = navigate.mock.calls[0]![1]!;
      expect(options.isCurrent!()).toBe(true);
      expect(acknowledge).not.toHaveBeenCalled();
      await view.render({ ...state, connectionGeneration: state.connectionGeneration! + 1 });
      expect(options.isCurrent!()).toBe(false);
      await act(async () => { options.onSettled!(); });
      expect(acknowledge).toHaveBeenCalledExactlyOnceWith({ documentOccurrence: "document-one", deliveryOccurrence: 1 });
      expect(setSidebarOwnerLayout).not.toHaveBeenCalled();
      await act(async () => { receive!(delivery(2, { kind: "projectLink", link })); });
      const second = navigate.mock.calls[1]![1]!;
      expect(second.isCurrent!()).toBe(true);
      await view.render({ ...state, connectionGeneration: state.connectionGeneration! + 1,
        route: { kind: "session", sessionId: "current" }, navigationRevision: 1 });
      await act(async () => { second.onSettled!(); });
      const header = view.container.querySelector('[data-project-header="target"]');
      expect(header).not.toBeNull();
      expect(document.activeElement).toBe(header);
      expect(acknowledge).toHaveBeenCalledWith({ documentOccurrence: "document-one", deliveryOccurrence: 2 });
    } finally { await view.dispose(); }
  });

  it("reveals the selected collapsed project in the sidebar without opening its latest task", async () => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const base = connectedState({ route: { kind: "session", sessionId: "current" },
      sessions: [session("current"), { ...session("latest"), projectId: "target", updatedAt: 50 }] });
    const state: ControllerState = { ...base, machinePresenceByProfile: { "profile-a": "current" },
      preferences: { ...base.preferences, sidebarOwnerLayouts: withSidebarOwnerLayout({}, "server-a", { collapsedProjectIds: ["target"] }) },
      snapshot: { ...base.snapshot, generation: 1n, targets: [{ id: "target", backendId: "backend", name: "Engine",
        workspaceId: "ws", workspaceName: "project", revision: 1n, trusted: true, pinned: false, archived: false }] } };
    const navigate = vi.fn(), setSidebarOwnerLayout = vi.fn(async () => undefined);
    const view = renderApp(state, { navigate, setSidebarOwnerLayout });
    try {
      await view.render();
      const header = view.container.querySelector<HTMLElement>('[data-project-header="target"]')!;
      expect(header.getAttribute("aria-expanded")).toBe("false");
      const trigger = view.container.querySelector<HTMLAnchorElement>(".skip-link")!;
      trigger.focus();
      const mac = currentAppShortcutPlatform() === "darwin";
      await act(async () => { trigger.dispatchEvent(new KeyboardEvent("keydown", {
        bubbles: true, cancelable: true, key: "K", code: "KeyK", shiftKey: true, ctrlKey: !mac, metaKey: mac
      })); });
      const input = document.querySelector<HTMLInputElement>('.command-palette [role="combobox"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "@engine");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
      expect(setSidebarOwnerLayout).toHaveBeenCalledWith({ collapsedProjectIds: [] });
      expect(document.activeElement).toBe(header);
      expect(navigate).not.toHaveBeenCalled();
    } finally { await view.dispose(); }
  });

  it("uses only selected live tasks in the mixed palette and disarms a retired task instead of choosing its namesake", async () => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const shared = { ...session("shared"), name: "Shared needle", updatedAt: 20 };
    const hidden = { ...session("hidden"), name: "Hidden needle", hidden: true };
    const sideChat: SessionView = { ...session("side"), name: "Side needle", derivationOrigin: {
      kind: "fork", sourceSessionId: shared.id, sideChat: true, sourceSessionAvailable: true, sourceMessageAvailable: true
    } };
    const base = connectedState({ route: { kind: "session", sessionId: "current" }, sessions: [session("current"), shared, hidden, sideChat] });
    const profile = { id: "profile-b", deviceId: "device-b", serverId: "server-b", name: "East", origin: "https://east.example" };
    const live = { profile, epoch: 3, partners: [], snapshot: { ...emptySnapshot(), generation: 7n, revision: 1n,
      sessions: [{ ...shared, generation: 8n, updatedAt: 10 }, hidden, sideChat] } };
    const initial: ControllerState = { ...base, profiles: [...base.profiles, profile], snapshot: { ...base.snapshot, generation: 1n },
      machinePresenceByProfile: { "profile-a": "current", "profile-b": "online" }, nativeTaskStatusLiveSources: [live],
      machineCaches: [machineCacheFromSnapshot(profile, { ...live.snapshot, sessions: [{ ...shared, name: "Cached needle" }] })] };
    const navigate = vi.fn<AppController["navigate"]>();
    const pending = deferred<void>();
    const openMachineSession = vi.fn<AppController["openMachineSession"]>(() => pending.promise);
    const searchRemoteSessionMessages = vi.fn<AppController["searchRemoteSessionMessages"]>();
    const searchAllSessionMessages = vi.fn<AppController["searchAllSessionMessages"]>();
    const view = renderApp(initial, { navigate, openMachineSession, searchRemoteSessionMessages, searchAllSessionMessages });
    await view.render();
    const trigger = view.container.querySelector<HTMLAnchorElement>(".skip-link")!;
    const editor = view.container.querySelector<HTMLInputElement>("#conversation-search-input")!;
    const dialog = () => document.querySelector<HTMLElement>('.command-palette[role="dialog"]');
    const input = () => dialog()!.querySelector<HTMLInputElement>('[role="combobox"]')!;
    const rows = () => [...dialog()!.querySelectorAll<HTMLButtonElement>("[data-task-option]")];
    const active = () => document.getElementById(input().getAttribute("aria-activedescendant") ?? "");
    const key = (element: HTMLElement, code: string, extra: KeyboardEventInit = {}) => {
      const mac = currentAppShortcutPlatform() === "darwin";
      const event = new KeyboardEvent("keydown", { key: code, code, cancelable: true, bubbles: true,
        ...(code === "KeyK" ? { key: "K", ctrlKey: !mac, metaKey: mac, shiftKey: true } : {}), ...extra });
      element.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const filter = (text: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), text);
      input().dispatchEvent(new Event("input", { bubbles: true }));
    });
    const open = async () => {
      trigger.focus();
      await act(async () => { expect(key(trigger, "KeyK")).toBe(true); });
      expect(document.activeElement).toBe(input());
    };
    editor.focus();
    await act(async () => { expect(key(editor, "KeyK")).toBe(false); });
    expect(document.activeElement).toBe(editor);
    trigger.focus();
    await act(async () => {
      expect(key(trigger, "KeyK", { isComposing: true })).toBe(false);
      expect(key(trigger, "KeyK", { shiftKey: false, key: "k" })).toBe(false);
    });
    expect(dialog()).toBeNull();
    await open();
    await filter(">new-maker");
    expect(rows()).toHaveLength(0);
    expect(active()?.dataset.commandId).toBe("new-maker");
    await act(async () => { key(input(), "Escape"); });
    expect(document.activeElement).toBe(trigger);

    await open();
    await filter("needle");
    expect(rows().map(row => row.querySelector("small")?.textContent)).toEqual(["Local", "East"]);
    expect(rows().map(row => row.querySelector("strong")?.textContent)).toEqual([shared.name, shared.name]);
    await act(async () => { key(input(), "ArrowDown"); });
    expect(active()).toBe(rows()[1]);
    const newer = { ...live, snapshot: { ...live.snapshot, sessions: [{ ...live.snapshot.sessions[0]!, updatedAt: 30 }] } };
    await view.render({ ...initial, nativeTaskStatusLiveSources: [newer] });
    expect(active()).toBe(rows()[0]);
    expect(active()?.textContent).toContain("East");
    const stale = rows()[0]!;
    const replaced = { ...initial, nativeTaskStatusLiveSources: [{ ...newer, epoch: 4 }] };
    await view.render(replaced);
    expect(input().hasAttribute("aria-activedescendant")).toBe(false);
    await act(async () => { key(input(), "Enter"); stale.click(); });
    expect(openMachineSession).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    await act(async () => { key(input(), "ArrowDown"); });
    const selected = rows()[0]!;
    await act(async () => { key(input(), "Enter", { isComposing: true }); key(input(), "Enter", { repeat: true }); });
    expect(openMachineSession).not.toHaveBeenCalled();
    await act(async () => { key(input(), "Enter"); selected.click(); });
    expect(openMachineSession).toHaveBeenCalledExactlyOnceWith(profile.id, shared.id, expect.objectContaining({
      serverId: profile.serverId, expectedGeneration: 8n, openAtLatest: true, isCurrent: expect.any(Function)
    }));
    const current = openMachineSession.mock.calls[0]![2]!.isCurrent!;
    expect(current()).toBe(true);
    expect(dialog()).toBeNull();
    await view.render({ ...replaced, machinePresenceByProfile: { ...initial.machinePresenceByProfile, "profile-b": "accessDenied" } });
    expect(current()).toBe(false);
    await act(async () => pending.resolve(undefined));
    await open();
    await filter("needle");
    expect(rows().map(row => row.querySelector("small")?.textContent)).toEqual(["Local"]);
    await view.render({ ...initial, nativeTaskStatusLiveSources: [{ ...live, profile: { ...profile, deviceId: "replaced" } }] });
    expect(rows()).toHaveLength(1);
    await view.render({ ...initial, preferences: { ...initial.preferences, machineSelection: [profile.id] } });
    expect(rows().map(row => row.querySelector("small")?.textContent)).toEqual(["East"]);
    expect(active()).toBeNull();
    await act(async () => { key(input(), "Enter"); });
    expect(openMachineSession).toHaveBeenCalledTimes(1);
    await view.render({ ...initial, machinePresenceByProfile: { ...initial.machinePresenceByProfile, "profile-b": "offline" } });
    expect(rows().map(row => row.querySelector("small")?.textContent)).toEqual(["Local"]);
    await act(async () => rows()[0]!.click());
    expect(navigate).toHaveBeenCalledExactlyOnceWith({ kind: "session", sessionId: shared.id, openAtLatest: true },
      { isCurrent: expect.any(Function) });
    expect(searchAllSessionMessages).not.toHaveBeenCalled();
    expect(searchRemoteSessionMessages).not.toHaveBeenCalled();
    await open();
    await view.render({ ...initial, connectionGeneration: 2 });
    expect(dialog()).toBeNull();
    await view.render({ ...initial, sessionAccess: { role: "guest", editableQueueItemIds: new Set<string>() } });
    trigger.focus();
    await act(async () => { expect(key(trigger, "KeyK")).toBe(false); });
    expect(dialog()).toBeNull();
  });

  it("passes a remote search hit into the owned machine open and lets a newer New Task navigation stand", async () => {
    vi.useFakeTimers();
    const task = session("remote-task");
    const initial = connectedState({ route: { kind: "session" } });
    const remote = { id: "profile-b", deviceId: "device-b", serverId: "server-b", name: "Remote", origin: "https://remote.example" };
    const match = { sessionId: task.id, eventId: "remote-event", timelineItemId: "remote-message", role: "assistant" as const,
      kind: "textMessage" as const, snippet: "Remote deployment needle", createdAt: 1, score: 1 };
    const pending = deferred<void>();
    const navigate = vi.fn<AppController["navigate"]>();
    const openMachineSession = vi.fn<AppController["openMachineSession"]>(() => pending.promise);
    const searchRemoteSessionMessages = vi.fn<AppController["searchRemoteSessionMessages"]>(async () => [{
      profileId: remote.id, serverId: remote.serverId, epoch: 1, isCurrent: () => true, status: "succeeded", matches: [match]
    }]);
    const fixture = renderApp({ ...initial, profiles: [...initial.profiles, remote], machinePresenceByProfile: { "profile-b": "online" },
      machineCaches: [{ profileId: remote.id, serverId: remote.serverId, name: remote.name, origin: remote.origin, updatedAt: 1,
        sessions: [{ id: task.id, name: task.name, state: "idle", pinned: false, archived: false, taskTags: [], lastActivityAt: 1 }] }] }, {
      navigate, openMachineSession, searchAllSessionMessages: async () => ({ matches: [], totalSize: 0, revision: 1n, vectorUsed: false, poolCapped: false }),
      searchRemoteSessionMessages
    });
    await fixture.render();
    const input = fixture.container.querySelector<HTMLInputElement>("#conversation-search-input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "needle");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => vi.advanceTimersByTimeAsync(CONVERSATION_KEYWORD_DEBOUNCE_MS));
    expect(searchRemoteSessionMessages).toHaveBeenCalledExactlyOnceWith("needle", expect.objectContaining({ semanticMode: "keyword" }));
    const hit = fixture.container.querySelector<HTMLButtonElement>(".conversation-search-result--remote .conversation-search-result__hit");
    expect(hit).not.toBeNull();
    expect(hit?.textContent).toContain(match.snippet);
    await act(async () => hit!.click());
    expect(openMachineSession).toHaveBeenCalledExactlyOnceWith(remote.id, task.id, { messageEventId: match.eventId, messageId: match.timelineItemId });
    await act(async () => fixture.container.querySelector<HTMLButtonElement>(".new-task-button")!.click());
    expect(navigate).toHaveBeenCalledExactlyOnceWith({ kind: "newSession" });
    await act(async () => pending.resolve(undefined));
    expect(navigate).toHaveBeenCalledExactlyOnceWith({ kind: "newSession" });
  });

  it("does not resolve an exact machine link against the previous machine snapshot during handoff", async () => {
    const sharedTask = session("shared-task");
    const loadSessionTimelinePage = vi.fn<AppController["loadSessionTimelinePage"]>(async () => ({ items: [] }));
    const route = {
      kind: "session",
      profileId: "profile-b",
      sessionId: sharedTask.id,
      messageId: "profile-b-message"
    } as const;
    const previousMachine = connectedState({ route, sessions: [sharedTask] });
    const fixture = renderApp(previousMachine, { loadSessionTimelinePage });

    await fixture.render();
    expect(fixture.container.textContent).toContain("Connecting to Joko");
    expect(fixture.container.textContent).not.toContain("The link did not identify another machine");
    expect(loadSessionTimelinePage).not.toHaveBeenCalled();

    const targetProfile = {
      id: "profile-b",
      deviceId: "device-b",
      serverId: "server-b",
      name: "Remote",
      origin: "https://remote.example"
    };
    await fixture.render({
      ...previousMachine,
      connectionState: "connecting",
      profiles: [...previousMachine.profiles, targetProfile],
      activeProfile: targetProfile
    });
    expect(fixture.container.textContent).toContain("Connecting to Joko");
    expect(fixture.container.textContent).not.toContain("The link did not identify another machine");
    expect(loadSessionTimelinePage).not.toHaveBeenCalled();
    await fixture.dispose();
  });

  it.each(["remote-only", "shared-task"])("activates the remote sidebar row from the first task shortcut (%s)", async (id) => {
    const local = session("shared-task");
    const initial = connectedState({ route: { kind: "session" }, sessions: [local] });
    const remote = { id: "profile-b", deviceId: "device-b", serverId: "server-b", name: "Remote", origin: "https://remote.example" };
    const navigate = vi.fn<AppController["navigate"]>();
    const openMachineSession = vi.fn<AppController["openMachineSession"]>(async () => undefined);
    const fixture = renderApp({
      ...initial,
      preferences: { ...initial.preferences, machineSelection: [remote.id] },
      profiles: [...initial.profiles, remote],
      machinePresenceByProfile: { [remote.id]: "online" },
      machineCaches: [{
        profileId: remote.id, serverId: remote.serverId, name: remote.name, origin: remote.origin, updatedAt: 1,
        sessions: [{ id, name: "Remote task", state: "idle", pinned: false, archived: false, taskTags: [], lastActivityAt: 1 }]
      }]
    }, { navigate, openMachineSession });
    await fixture.render();
    const row = fixture.container.querySelector<HTMLButtonElement>(`.remote-machine-session-sections button[data-session-id='${id}']`);
    expect(row?.dataset.machineProfile).toBe(remote.id);
    vi.spyOn(row!, "getClientRects").mockReturnValue({ length: 1 } as DOMRectList);
    await pressTaskShortcut(1);
    expect(openMachineSession).toHaveBeenCalledExactlyOnceWith(remote.id, id);
    expect(navigate).not.toHaveBeenCalled();
  });

  it.each([
    { width: 185, columns: 1, domOrder: ["a", "b", "c"] },
    { width: 270, columns: 2, domOrder: ["a", "c", "b"] },
    { width: 380, columns: 3, domOrder: ["a", "b", "c"] }
  ])("opens the second visible pinned card with $columns columns", async ({ width, columns, domOrder }) => {
    const navigate = vi.fn<AppController["navigate"]>();
    const sessions = ["a", "b", "c"].map((id, index) => ({ ...session(id), pinned: true, updatedAt: 10 - index }));
    const initial = connectedState({ route: { kind: "session" }, sessions });
    vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(function(this: Element) {
      return this.matches(".pinned-card-masonry") ? width : 0;
    });
    const fixture = renderApp({
      ...initial,
      preferences: {
        ...initial.preferences,
        sidebarDisplayPreferences: { ...initial.preferences.sidebarDisplayPreferences, pinnedViewMode: "card" }
      }
    }, { navigate });
    await fixture.render();
    expect(fixture.container.querySelector("[data-pinned-card-column-count]")?.getAttribute("data-pinned-card-column-count")).toBe(String(columns));
    const rows = [...fixture.container.querySelectorAll<HTMLButtonElement>(".pinned-card-masonry button[data-session-id]")];
    expect(rows.map(row => row.dataset.sessionId)).toEqual(domOrder);
    for (const row of rows) vi.spyOn(row, "getClientRects").mockReturnValue({ length: 1 } as DOMRectList);
    await pressTaskShortcut(2);
    expect(navigate).toHaveBeenCalledExactlyOnceWith({ kind: "session", sessionId: "b" });
  });

  it("keeps split reconciliation from substituting a task while the original node handoff is pending", async () => {
    const a = connectedState({ route: { kind: "session", profileId: "profile-a", sessionId: "original" }, sessions: [session("original")] });
    const profile = { id: "profile-b", deviceId: "device-b", serverId: "handoff-server-b", name: "Remote", origin: "https://remote.example" };
    const target = session("selected-remote"), fallback = session("first-remote-pane");
    const b = { ...connectedState({ route: a.route, sessions: [fallback, target] }),
      profiles: [...a.profiles, profile], activeProfile: profile, connectionGeneration: 2 };
    const navigate = vi.fn<AppController["navigate"]>();
    let pending = true;
    const fixture = renderApp(a, { navigate, isMachineRouteHandoffPending: () => pending });
    writeSessionSplitLayout(profile.serverId, addSessionSplit({}, target.id, fallback.id, "right"));
    try {
      await fixture.render();
      await fixture.render(b);
      expect(navigate).not.toHaveBeenCalled();
      pending = false;
      await fixture.render({ ...b, route: { kind: "session", profileId: profile.id, sessionId: target.id } });
      expect(navigate).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(fixture.container.querySelector(`.session-pane[data-input-session-id="${target.id}"]`)).not.toBeNull());
    } finally {
      writeSessionSplitLayout(profile.serverId, {});
      await fixture.dispose();
    }
  });

  it("does not clobber a cross-machine handoff route when the mutable handoff ref clears before the stale render effect flushes", async () => {
    const a = connectedState({ route: { kind: "session", profileId: "profile-a", sessionId: "original" }, sessions: [session("original")] });
    const profile = { id: "profile-b", deviceId: "device-b", serverId: "handoff-server-b", name: "Remote", origin: "https://remote.example" };
    const target = session("selected-remote");
    const b = {
      ...connectedState({ route: a.route, sessions: [target] }),
      profiles: [...a.profiles, profile],
      activeProfile: profile,
      connectionGeneration: 2,
      machineRouteHandoffPending: true,
    };
    const navigate = vi.fn<AppController["navigate"]>();
    // Simulate hashchange finishing and clearing the mutable ref before the intermediate render's useEffect flushes.
    const fixture = renderApp(a, { navigate, isMachineRouteHandoffPending: () => false });
    try {
      await fixture.render();
      await fixture.render(b);
      expect(navigate).not.toHaveBeenCalled();
      await fixture.render({
        ...b,
        machineRouteHandoffPending: false,
        route: { kind: "session", profileId: profile.id, serverId: profile.serverId, sessionId: target.id },
      });
      expect(navigate).not.toHaveBeenCalled();
    } finally {
      await fixture.dispose();
    }
  });

  it("renders exact-owner recovery when the linked task is missing after handoff", async () => {
    const fixture = renderApp({
      ...connectedState({
        route: { kind: "session", profileId: "profile-a", sessionId: "missing-task" },
        sessions: [session("another-task")]
      }),
      error: "This cached task no longer exists on the selected machine."
    });

    await fixture.render();
    expect(fixture.container.textContent).toContain("This linked task is unavailable on the current machine.");
    expect(fixture.container.textContent).toContain("This cached task no longer exists on the selected machine.");
    expect(fixture.container.textContent).not.toContain("Connecting to Joko");
    expect(fixture.container.textContent).not.toContain("The link did not identify another machine");
    await fixture.dispose();
  });

  it("does not reuse an around-message window from another machine with the same task id", async () => {
    const sharedTask = session("shared-task");
    const linkedMessage = timelineItem("shared-message");
    const loadSessionTimelineAround = vi.fn<AppController["loadSessionTimelineAround"]>()
      .mockResolvedValueOnce([linkedMessage])
      .mockResolvedValueOnce([]);
    const fixture = renderApp(connectedState({
      route: {
        kind: "session",
        profileId: "profile-a",
        sessionId: sharedTask.id,
        messageId: linkedMessage.id,
        messageEventId: "event-a"
      },
      sessions: [sharedTask]
    }), { loadSessionTimelineAround });

    await fixture.render();
    await act(async () => {
      await vi.waitFor(() => expect(loadSessionTimelineAround).toHaveBeenCalledTimes(1));
    });

    const targetProfile = {
      id: "profile-b",
      deviceId: "device-b",
      serverId: "server-b",
      name: "Remote",
      origin: "https://remote.example"
    };
    await fixture.render({
      ...connectedState({
        route: {
          kind: "session",
          profileId: targetProfile.id,
          sessionId: sharedTask.id,
          messageId: linkedMessage.id,
          messageEventId: "event-b"
        },
        sessions: [sharedTask]
      }),
      profiles: [targetProfile],
      activeProfile: targetProfile
    });
    await act(async () => {
      await vi.waitFor(() => expect(loadSessionTimelineAround).toHaveBeenCalledTimes(2));
    });
    expect(loadSessionTimelineAround).toHaveBeenLastCalledWith(sharedTask.id, "event-b", 160);
    await fixture.dispose();
  });

  it("marks and fills a gap between an older search hit and the newest timeline using the original history cursor", async () => {
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("timeline") ? 600 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("timeline") ? 720 : 0;
    });
    const task = session("task-gap");
    const linked = { ...timelineItem("older linked reply"), sequence: 10n, createdAt: 100 };
    const between = { ...timelineItem("still-existing intermediate message"), sequence: 200n, createdAt: 200 };
    const latest = { ...timelineItem("latest question"), kind: "user" as const, sequence: 400n, createdAt: 300 };
    const gapPage = deferred<Awaited<ReturnType<AppController["loadSessionTimelinePage"]>>>();
    const loadSessionTimelinePage = vi.fn<AppController["loadSessionTimelinePage"]>()
      .mockResolvedValueOnce({ items: [latest], nextBeforeCursor: historyCursor(400n) })
      .mockReturnValueOnce(gapPage.promise);
    const loadSessionTimelineAround = vi.fn<AppController["loadSessionTimelineAround"]>().mockResolvedValue([linked]);
    const initial = connectedState({ route: { kind: "session", sessionId: task.id, messageId: linked.id, messageEventId: "older-event" }, sessions: [task] });
    const fixture = renderApp({ ...initial, preferences: { ...initial.preferences, messageNavRailEnabled: false } }, { loadSessionTimelinePage, loadSessionTimelineAround });
    await fixture.render();
    expect(loadSessionTimelinePage).toHaveBeenLastCalledWith(task.id, historyCursor(400n), 240);
    const gap = () => fixture.container.querySelector(".timeline-history-gap");
    expect(gap()?.textContent).toContain("Loading earlier activity");
    expect(fixture.container.textContent).toContain(linked.text);
    await act(async () => gapPage.resolve({ items: [linked, between], nextBeforeCursor: historyCursor(10n) }));
    expect(fixture.container.textContent).toContain(between.text);
    expect(gap()).toBeNull();
    expect(loadSessionTimelinePage).toHaveBeenCalledTimes(2);
    expect(loadSessionTimelineAround).toHaveBeenCalledExactlyOnceWith(task.id, "older-event", 160);
  });

  it("keeps an adopted message link consumed after deletion and resolves a new opening separately", async () => {
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("timeline") ? 600 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("timeline") ? 720 : 0;
    });
    const task = session("task-a");
    const linkedMessage = timelineItem("shared-message");
    const neighbor = { ...timelineItem("surviving-answer"), sequence: 2n };
    const loadSessionTimelineAround = vi.fn<AppController["loadSessionTimelineAround"]>()
      .mockResolvedValueOnce([linkedMessage])
      .mockResolvedValueOnce([]);
    const initial = connectedState({
      route: {
        kind: "session",
        profileId: "profile-a",
        sessionId: task.id,
        messageId: linkedMessage.id,
        messageEventId: "event-a"
      },
      sessions: [task]
    });
    const fixture = renderApp(initial, { loadSessionTimelineAround });

    await fixture.render();
    expect(loadSessionTimelineAround).toHaveBeenCalledOnce();
    expect(fixture.container.querySelector('[data-message-client-id="shared-message"]')?.closest(".timeline__row")
      ?.getAttribute("aria-current")).toBe("true");
    const afterDeletion = {
      ...initial,
      snapshot: {
        ...initial.snapshot,
        timelineHistoryRevisionBySession: new Map([[task.id, 1n]]),
        timelineBySession: new Map([[task.id, [neighbor]]])
      }
    };
    await fixture.render(afterDeletion);
    expect(loadSessionTimelineAround).toHaveBeenCalledOnce();
    expect(fixture.container.textContent).toContain(neighbor.text);
    expect(fixture.container.textContent).not.toContain(linkedMessage.text);
    expect(fixture.container.textContent).not.toContain("That message is no longer available in the task timeline.");

    await fixture.render({ ...afterDeletion, navigationRevision: 1 });
    expect(loadSessionTimelineAround).toHaveBeenCalledTimes(2);
    expect(loadSessionTimelineAround).toHaveBeenLastCalledWith(task.id, "event-a", 160);
    expect(fixture.container.textContent).toContain("That message is no longer available in the task timeline.");
    await fixture.dispose();
  });

  it.each(["branch", "deletion", "connection"] as const)("keeps a selected reply through a late observed marker but drops it on a new %s", async change => {
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("timeline") ? 600 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("timeline") ? 720 : 0;
    });
    const task = session("original-task");
    const item = timelineItem("Original Pi plugin evidence");
    const initial = connectedState({ route: { kind: "session", sessionId: task.id }, sessions: [task] });
    const replacement = deferred<Awaited<ReturnType<AppController["loadSessionTimelinePage"]>>>();
    const loadSessionTimelinePage = vi.fn<AppController["loadSessionTimelinePage"]>()
      .mockResolvedValueOnce({ items: [item], nativeMarkers: ["first", "second"] })
      .mockReturnValue(replacement.promise);
    const fixture = renderApp(initial, { loadSessionTimelinePage });
    await fixture.render();
    const text = fixture.container.querySelector(".message-assistant__body p")!.firstChild!;
    expect(text.textContent).toBe(item.text);
    const selection = document.getSelection()!;
    selection.setBaseAndExtent(text, 8, text, 19);
    for (const [revision, marker] of [[1n, "first"], [2n, "second"]] as const) {
      await fixture.render({ ...initial, snapshot: { ...initial.snapshot,
        timelineHistoryRevisionBySession: new Map([[task.id, revision]]),
        timelineNativeMarkerBySession: new Map([[task.id, marker]]) } });
      expect(fixture.container.querySelector(".message-assistant__body p")?.firstChild).toBe(text);
      expect(selection.toString()).toBe(" Pi plugin ");
    }
    expect(loadSessionTimelinePage).toHaveBeenCalledTimes(3);
    await fixture.render({ ...initial, connectionGeneration: change === "connection" ? 2 : 1,
      snapshot: { ...initial.snapshot, timelineHistoryRevisionBySession: new Map([[task.id, 3n]]),
        timelineNativeMarkerBySession: change === "deletion" ? undefined : new Map([[task.id, change === "branch" ? "unseen" : "second"]]) } });
    expect(text.isConnected).toBe(false);
    expect(fixture.container.textContent).not.toContain(item.text);
    await act(async () => replacement.resolve({ items: [] }));
    expect(fixture.container.textContent).not.toContain(item.text);
    await fixture.dispose();
  });

  it("resolves an unconsumed message link against the new history revision", async () => {
    const task = session("task-a");
    const linkedMessage = timelineItem("shared-message");
    const original = deferred<readonly TimelineItemView[]>();
    const replacement = deferred<readonly TimelineItemView[]>();
    const loadSessionTimelineAround = vi.fn<AppController["loadSessionTimelineAround"]>()
      .mockReturnValueOnce(original.promise)
      .mockReturnValueOnce(replacement.promise);
    const initial = connectedState({
      route: { kind: "session", sessionId: task.id, messageId: linkedMessage.id, messageEventId: "event-a" },
      sessions: [task]
    });
    const fixture = renderApp(initial, { loadSessionTimelineAround });

    await fixture.render();
    expect(loadSessionTimelineAround).toHaveBeenCalledOnce();
    await fixture.render({
      ...initial,
      snapshot: { ...initial.snapshot, timelineHistoryRevisionBySession: new Map([[task.id, 1n]]) }
    });
    expect(loadSessionTimelineAround).toHaveBeenCalledTimes(2);

    await act(async () => original.resolve([linkedMessage]));
    expect(fixture.container.textContent).not.toContain(linkedMessage.text);
    expect(fixture.container.querySelector(".action-progress")).not.toBeNull();
    await act(async () => replacement.resolve([]));
    expect(fixture.container.textContent).toContain("That message is no longer available in the task timeline.");
    await fixture.dispose();
  });

  it.each(["original", "rebound"] as const)("scopes message deletion in a non-route split pane to the %s view", async (scope) => {
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1_000);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("timeline") ? 600 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("timeline") ? 720 : 0;
    });
    const taskA = session("task-a");
    const taskB = { ...session("task-b"), generation: 8n };
    const messageA = { ...timelineItem("answer-a"), sourceEventId: "event-a" };
    const messageB = { ...timelineItem("answer-b"), sourceEventId: "event-b" };
    const initial = connectedState({ route: { kind: "session", sessionId: taskA.id }, sessions: [taskA, taskB] });
    const profile = { ...initial.activeProfile!, serverId: "message-delete-split-test" };
    const original = deferred<void>();
    const deleteSessionMessage = vi.fn<AppController["deleteSessionMessage"]>()
      .mockReturnValueOnce(original.promise)
      .mockResolvedValueOnce(undefined);
    const navigate = vi.fn();
    const state: ControllerState = {
      ...initial,
      profiles: [profile],
      activeProfile: profile,
      snapshot: {
        ...initial.snapshot,
        timelineBySession: new Map([[taskA.id, [messageA]], [taskB.id, [messageB]]]),
        backends: [{ id: taskB.backendId, name: "Pi", version: "1", health: "healthy",
          capabilities: new Map([["session.message_delete", { name: "session.message_delete", supported: true, options: [] }]]) }]
      }
    };
    window.location.hash = "#/tasks/task-a";
    writeSessionSplitLayout(profile.serverId, addSessionSplit({}, taskB.id, taskA.id, "right"));
    const fixture = renderApp(state, { deleteSessionMessage, navigate });
    const dialog = () => document.querySelector(".message-delete-dialog");
    const confirm = () => dialog()?.querySelector<HTMLButtonElement>("button.button--danger");
    const openB = async (): Promise<void> => {
      const pane = fixture.container.querySelector('[data-session-split-pane="task-b"]')!;
      const row = pane.querySelector('[data-message-client-id="answer-b"]')?.closest(".timeline__row");
      const more = row?.querySelector<HTMLElement>("summary");
      expect(more).toBeInstanceOf(HTMLElement);
      await act(async () => {
        more?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
        more?.click();
      });
      const remove = pane.querySelector<HTMLButtonElement>(
        '[data-message-client-id="answer-b"] button[role="menuitem"][aria-label="Delete this message"]'
      );
      expect(remove).toBeInstanceOf(HTMLButtonElement);
      await act(async () => remove?.click());
      expect(dialog()).not.toBeNull();
    };
    const clickConfirm = async (): Promise<void> => {
      const button = confirm();
      expect(button).toBeInstanceOf(HTMLButtonElement);
      await act(async () => { button?.click(); button?.click(); });
    };
    try {
      await fixture.render();
      expect(fixture.container.querySelector('[data-session-split-pane="task-a"]')).not.toBeNull();
      await openB();
      await clickConfirm();
      expect(deleteSessionMessage).toHaveBeenCalledExactlyOnceWith(taskB.id, "event-b", 8n);
      expect(dialog()?.getAttribute("aria-busy")).toBe("true");
      expect(navigate).not.toHaveBeenCalled();
      expect(window.location.hash).toBe("#/tasks/task-a");
      if (scope === "original") {
        await act(async () => original.resolve());
      } else {
        await fixture.render({ ...state, connectionGeneration: 2 });
        expect(dialog()).toBeNull();
        await openB();
        await act(async () => original.reject(new Error("Previous connection failed")));
        expect(dialog()?.querySelector("[role='alert']")).toBeNull();
        expect(dialog()?.getAttribute("aria-busy")).toBe("false");
        await clickConfirm();
        expect(deleteSessionMessage.mock.calls).toEqual([[taskB.id, "event-b", 8n], [taskB.id, "event-b", 8n]]);
      }
      expect(dialog()).toBeNull();
    } finally {
      await fixture.dispose();
      writeSessionSplitLayout(profile.serverId, {});
    }
  });

  it.each(["matching", "different"] as const)("only replaces the source split slot when the child has %s lineage", async (lineage) => {
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1_000);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("timeline") ? 600 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("timeline") ? 720 : 0;
    });
    const taskA = session("task-a");
    const taskB = { ...session("task-b"), generation: 8n };
    const prompt = { ...timelineItem("prompt-b"), kind: "user" as const, sourceEventId: "event-b", nativeParentEntryId: "previous-native-entry" };
    const child: SessionView = {
      ...session("task-fork"),
      derivationOrigin: { kind: "fork", sourceSessionId: taskB.id, sourceMessageId: prompt.id,
        sourceEventId: lineage === "matching" ? "event-b" : "different-event", sourceSessionAvailable: true, sourceMessageAvailable: true }
    };
    const initial = connectedState({ route: { kind: "session", sessionId: taskA.id }, sessions: [taskA, taskB] });
    const profile = { ...initial.activeProfile!, serverId: "message-fork-split-test" };
    const branch = deferred<string>();
    const original = { operationId: "original-fork", sourceSessionId: taskB.id, sourceGeneration: "7", backendId: taskB.backendId,
      targetId: taskB.targetId, messageId: prompt.id, eventId: "event-b", nativeEntryId: "previous-native-entry", displayName: "Original branch" };
    const readPendingMessageFork = vi.fn<AppController["readPendingMessageFork"]>(async () => lineage === "different" ? original : undefined);
    const forkMessage = vi.fn<AppController["forkMessage"]>(() => branch.promise);
    const navigate = vi.fn();
    const state: ControllerState = {
      ...initial, profiles: [profile], activeProfile: profile,
      snapshot: {
        ...initial.snapshot,
        timelineBySession: new Map([[taskB.id, [prompt]]]),
        backends: [{ id: taskB.backendId, name: "Codex", version: "1", health: "healthy",
          capabilities: new Map([["session.fork", { name: "session.fork", supported: true, options: [] }]]) }]
      }
    };
    window.location.hash = "#/tasks/task-a";
    writeSessionSplitLayout(profile.serverId, addSessionSplit({}, taskB.id, taskA.id, "right"));
    const fixture = renderApp(state, { forkMessage, readPendingMessageFork, navigate });
    try {
      await fixture.render();
      const pane = (id: string) => fixture.container.querySelector(`[data-session-split-pane="${id}"]`);
      const fork = pane(taskB.id)?.querySelector<HTMLButtonElement>('button[aria-label="Fork from here"]');
      expect(fork).toBeInstanceOf(HTMLButtonElement);
      await act(async () => { fork?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); fork?.click(); });
      const confirm = fixture.container.querySelector<HTMLButtonElement>('[data-message-fork-confirm="true"]');
      expect(confirm).toBeInstanceOf(HTMLButtonElement);
      await act(async () => { confirm?.click(); confirm?.click(); });
      expect(readPendingMessageFork).toHaveBeenCalledExactlyOnceWith(taskB.id, "event-b");
      if (lineage === "different") expect(forkMessage).toHaveBeenCalledExactlyOnceWith(original, expect.any(Function), true);
      else expect(forkMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        operationId: expect.any(String), messageId: prompt.id, eventId: "event-b", sourceGeneration: "8", sourceSessionId: taskB.id,
        nativeEntryId: "previous-native-entry", draft: expect.objectContaining({ text: "prompt-b" })
      }), expect.any(Function), false);
      await act(async () => { pane(taskA.id)?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); });
      await act(async () => branch.resolve(child.id));
      expect(pane(taskB.id)).not.toBeNull();
      expect(navigate).not.toHaveBeenCalled();

      await fixture.render({ ...state, snapshot: { ...state.snapshot, sessions: [taskA, taskB, child] } });
      expect(pane(taskA.id)).not.toBeNull();
      if (lineage === "matching") {
        expect(navigate).toHaveBeenCalledExactlyOnceWith({ kind: "session", sessionId: child.id });
        expect(pane(taskB.id)).toBeNull();
        expect(pane(child.id)).not.toBeNull();
      } else {
        expect(navigate).not.toHaveBeenCalled();
        expect(pane(taskB.id)).not.toBeNull();
        expect(pane(child.id)).toBeNull();
      }
    } finally {
      await fixture.dispose();
      writeSessionSplitLayout(profile.serverId, {});
    }
  });

  it.each(["continues reading", "scrolls again"] as const)("restores a freshly read neighbor of the deleted viewport anchor when the reader %s", async (reading) => {
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("timeline") ? 600 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("timeline") ? 720 : 0;
    });
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("timeline")) return new DOMRect(0, 100, 720, 600);
      if (this.dataset?.timelineItemId === "deleted-anchor") return new DOMRect(0, 92, 720, 40);
      if (this.dataset?.timelineItemId === "surviving-neighbor") return new DOMRect(0, 140, 720, 40);
      return new DOMRect(0, 280, 720, 40);
    });
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const task = session("task-old-history");
    const deleted = { ...timelineItem("deleted-anchor"), sourceEventId: "deleted-event" };
    const neighbor = { ...timelineItem("surviving-neighbor"), sourceEventId: "neighbor-event", sequence: 2n };
    const latest = { ...timelineItem("latest-answer"), sequence: 510n };
    const before = { opaqueToken: "before-latest", generation: 1n, sequence: 510n };
    const loadSessionTimelinePage = vi.fn<AppController["loadSessionTimelinePage"]>()
      .mockResolvedValueOnce({ items: [latest], nextBeforeCursor: before })
      .mockResolvedValueOnce({ items: [deleted, neighbor] })
      .mockResolvedValueOnce({ items: [latest] });
    const around = deferred<readonly TimelineItemView[]>();
    const loadSessionTimelineAround = vi.fn<AppController["loadSessionTimelineAround"]>(() => around.promise);
    const base = connectedState({ route: { kind: "session", sessionId: task.id }, sessions: [task] });
    const initial: ControllerState = {
      ...base, preferences: { ...base.preferences, messageNavRailEnabled: false },
      snapshot: { ...base.snapshot, timelineBySession: new Map([[task.id, [latest]]]) }
    };
    const fixture = renderApp(initial, { loadSessionTimelinePage, loadSessionTimelineAround,
      listPartners: async () => ({ partners: [], directory: { revision: 1n, activeCount: 0, archivedCount: 0,
        errorCount: 0, updatedAt: 1, templates: [] } }) });
    await fixture.render();
    const earlier = Array.from(fixture.container.querySelectorAll("button")).find((button) => button.textContent === "Load earlier activity");
    expect(earlier).toBeInstanceOf(HTMLButtonElement);
    await act(async () => earlier?.click());
    expect(loadSessionTimelinePage).toHaveBeenLastCalledWith(task.id, before, 240);
    expect(fixture.container.textContent).toContain(deleted.text);
    const viewport = fixture.container.querySelector<HTMLDivElement>(".timeline")!;
    now = 1_000;
    await act(async () => {
      viewport.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -180 }));
      viewport.scrollTop = 240;
      viewport.dispatchEvent(new Event("scroll"));
    });
    const scrollTo = vi.mocked(viewport.scrollTo);
    scrollTo.mockClear();

    await fixture.render({ ...initial, snapshot: { ...initial.snapshot,
      timelineHistoryRevisionBySession: new Map([[task.id, 12n]]),
      timelineMessageDeletionBySession: new Map([[task.id, { previousRevision: 0n, revision: 12n, eventIds: [deleted.sourceEventId] }]])
    } });
    expect(loadSessionTimelineAround).toHaveBeenCalledExactlyOnceWith(task.id, neighbor.sourceEventId, 160);
    expect(fixture.container.textContent).not.toContain(deleted.text);
    expect(fixture.container.textContent).not.toContain(neighbor.text);
    if (reading === "scrolls again") {
      await act(async () => viewport.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -180 })));
    }
    await act(async () => around.resolve([neighbor]));
    if (reading === "continues reading") {
      expect(fixture.container.textContent).toContain(neighbor.text);
      expect(scrollTo).toHaveBeenCalledWith({ top: 288, behavior: "auto" });
    } else {
      expect(fixture.container.textContent).not.toContain(neighbor.text);
    }
    expect(fixture.container.textContent).toContain(latest.text);
    await fixture.dispose();
  });

  it.each(["succeeds", "fails"])("keeps the first message location when the later around read %s", async (outcome) => {
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("timeline") ? 600 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("timeline") ? 720 : 0;
    });
    const task = session("task-a");
    const linkedMessage = timelineItem("linked-answer");
    const firstPage = deferred<Awaited<ReturnType<AppController["loadSessionTimelinePage"]>>>();
    const around = deferred<readonly TimelineItemView[] | Error>();
    const loadSessionTimelinePage = vi.fn<AppController["loadSessionTimelinePage"]>(() => firstPage.promise);
    const loadSessionTimelineAround = vi.fn<AppController["loadSessionTimelineAround"]>(async () => {
      const result = await around.promise;
      if (result instanceof Error) throw result;
      return result;
    });
    const fixture = renderApp(connectedState({
      route: { kind: "session", sessionId: task.id, messageId: linkedMessage.id, messageEventId: "event-a" },
      sessions: [task]
    }), { loadSessionTimelinePage, loadSessionTimelineAround });

    await fixture.render();
    expect(loadSessionTimelinePage).toHaveBeenCalledWith(task.id, undefined, 240);
    expect(loadSessionTimelineAround).toHaveBeenCalledWith(task.id, "event-a", 160);
    expect(fixture.container.querySelector(".action-progress")).not.toBeNull();

    await act(async () => firstPage.resolve({ items: [linkedMessage] }));
    const viewport = fixture.container.querySelector<HTMLDivElement>(".timeline")!;
    const row = viewport.querySelector('[data-message-client-id="linked-answer"]')?.closest<HTMLElement>(".timeline__row");
    expect(row?.getAttribute("aria-current")).toBe("true");
    expect(document.activeElement).toBe(row);
    expect(fixture.container.querySelector(".action-progress")).toBeNull();
    await act(async () => {
      viewport.focus();
      viewport.scrollTop = 200;
      viewport.dispatchEvent(new Event("scroll"));
    });
    const scrollTo = vi.mocked(viewport.scrollTo);
    scrollTo.mockClear();

    await act(async () => around.resolve(outcome === "succeeds" ? [linkedMessage] : new Error("Controlled late around failure")));
    expect(viewport.scrollTop).toBe(200);
    expect(scrollTo).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(viewport);
    expect(fixture.container.textContent).not.toContain("Controlled late around failure");
    await fixture.dispose();
  });

  it("reuses history during navigation but reads the latest page after reconnecting with an unchanged Session descriptor", async () => {
    const task = session("task-a");
    const initial = connectedState({ route: { kind: "session", sessionId: task.id }, sessions: [task] });
    const loadSessionTimelinePage = vi.fn<AppController["loadSessionTimelinePage"]>()
      .mockResolvedValueOnce({ items: [timelineItem("earlier-answer")] })
      .mockResolvedValueOnce({ items: [{ ...timelineItem("offline-answer"), sequence: 2n }] });
    const fixture = renderApp(initial, { loadSessionTimelinePage });
    await fixture.render();
    expect(loadSessionTimelinePage).toHaveBeenCalledOnce();
    await fixture.render({ ...initial, route: { kind: "settings" } });
    await fixture.render();
    expect(loadSessionTimelinePage).toHaveBeenCalledOnce();

    await fixture.render({ ...initial, connectionState: "offline" });
    await fixture.render();
    expect(loadSessionTimelinePage).toHaveBeenCalledTimes(2);
    expect(loadSessionTimelinePage).toHaveBeenLastCalledWith(task.id, undefined, 240);
    await fixture.dispose();
  });

  it("keeps the cursor between a refreshed latest page and an exhausted older window", async () => {
    const task = session("task-a");
    const initial = connectedState({ route: { kind: "session", sessionId: task.id }, sessions: [task] });
    const earlier = timelineItem("earlier-answer");
    const middle = { ...timelineItem("middle-answer"), sequence: 2n };
    const latest = { ...timelineItem("latest-answer"), sequence: 3n };
    const loadSessionTimelinePage = vi.fn<AppController["loadSessionTimelinePage"]>()
      .mockResolvedValueOnce({ items: [earlier] })
      .mockResolvedValueOnce({ items: [latest], nextBeforeCursor: historyCursor(3n) })
      .mockResolvedValueOnce({ items: [earlier, middle] });
    const fixture = renderApp(initial, { loadSessionTimelinePage });
    await fixture.render();
    await fixture.render({ ...initial, connectionState: "offline" });
    await fixture.render({ ...initial, snapshot: { ...initial.snapshot, sessions: [{ ...task, updatedAt: 2 }] } });
    await act(async () => {
      fixture.container.querySelector(".timeline")!.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    await act(async () => {
      [...fixture.container.querySelectorAll("button")].find(button => button.textContent === "Load earlier activity")?.click();
    });
    expect(loadSessionTimelinePage).toHaveBeenCalledTimes(3);
    expect(loadSessionTimelinePage).toHaveBeenLastCalledWith(task.id, historyCursor(3n), 240);
    await fixture.dispose();
  });

  it("reports a message-only link after authoritative history is exhausted", async () => {
    const task = session("task-a");
    const loadSessionTimelinePage = vi.fn(async () => ({ items: [] }));
    const fixture = renderApp(connectedState({
      route: { kind: "session", sessionId: task.id, messageId: "missing-message" },
      sessions: [task]
    }), { loadSessionTimelinePage });
    await fixture.render();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(loadSessionTimelinePage).toHaveBeenCalledOnce();
    expect(fixture.container.textContent).toContain("That message is no longer available in the task timeline.");
    await fixture.dispose();
  });

  it("fails a message-only history search stable and offers an explicit retry", async () => {
    const task = session("task-a");
    const loadSessionTimelinePage = vi.fn<AppController["loadSessionTimelinePage"]>(async (_sessionId, beforeCursor) => {
      if (beforeCursor === undefined) return { items: [], nextBeforeCursor: historyCursor(10n) };
      throw new Error("history unavailable");
    });
    const fixture = renderApp(connectedState({
      route: { kind: "session", sessionId: task.id, messageId: "missing-message" },
      sessions: [task]
    }), { loadSessionTimelinePage });

    await fixture.render();
    await act(async () => {
      await vi.waitFor(() => {
        expect(loadSessionTimelinePage).toHaveBeenCalledTimes(2);
        expect(fixture.container.textContent).toContain("Message search is unavailable.");
        expect(fixture.container.textContent).toContain("Retry");
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(loadSessionTimelinePage).toHaveBeenCalledTimes(2);
    const retry = [...fixture.container.querySelectorAll("button")]
      .find((button) => button.textContent === "Retry");
    expect(retry).toBeDefined();
    await act(async () => { retry?.click(); });
    await act(async () => {
      await vi.waitFor(() => expect(loadSessionTimelinePage).toHaveBeenCalledTimes(3));
    });
    expect(loadSessionTimelinePage).toHaveBeenLastCalledWith(task.id, historyCursor(10n), 240);
    expect(fixture.container.textContent).toContain("Message search is unavailable.");
    await fixture.dispose();
  });

  it.each([
    ["repeats", historyCursor(10n)],
    ["moves forward", historyCursor(11n)]
  ])("fails a message-only history search when the next cursor %s", async (_case, stalledCursor) => {
    const task = session("task-a");
    const loadSessionTimelinePage = vi.fn<AppController["loadSessionTimelinePage"]>(async (_sessionId, beforeCursor) => ({
      items: [],
      nextBeforeCursor: beforeCursor === undefined ? historyCursor(10n) : stalledCursor
    }));
    const fixture = renderApp(connectedState({
      route: { kind: "session", sessionId: task.id, messageId: "missing-message" },
      sessions: [task]
    }), { loadSessionTimelinePage });

    await fixture.render();
    await act(async () => {
      await vi.waitFor(() => {
        expect(loadSessionTimelinePage).toHaveBeenCalledTimes(2);
        expect(fixture.container.textContent).toContain("That message is no longer available in the task timeline.");
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(loadSessionTimelinePage).toHaveBeenCalledTimes(2);
    await fixture.dispose();
  });

  it("restarts message traversal when the authoritative history revision changes", async () => {
    const task = session("task-a");
    const linkedMessage = timelineItem("older-message");
    const stalePage = deferred<Awaited<ReturnType<AppController["loadSessionTimelinePage"]>>>();
    const loadSessionTimelinePage = vi.fn<AppController["loadSessionTimelinePage"]>()
      .mockResolvedValueOnce({ items: [], nextBeforeCursor: historyCursor(10n) })
      .mockImplementationOnce(async () => stalePage.promise)
      .mockResolvedValueOnce({ items: [], nextBeforeCursor: historyCursor(20n) })
      .mockResolvedValueOnce({ items: [linkedMessage] });
    const initial = connectedState({
      route: { kind: "session", sessionId: task.id, messageId: linkedMessage.id },
      sessions: [task]
    });
    const fixture = renderApp(initial, { loadSessionTimelinePage });

    await fixture.render();
    await act(async () => {
      await vi.waitFor(() => expect(loadSessionTimelinePage).toHaveBeenCalledTimes(2));
    });
    await fixture.render({
      ...initial,
      snapshot: {
        ...initial.snapshot,
        timelineHistoryRevisionBySession: new Map([[task.id, 1n]])
      }
    });
    await act(async () => {
      await vi.waitFor(() => expect(loadSessionTimelinePage).toHaveBeenCalledTimes(4));
    });
    expect(loadSessionTimelinePage.mock.calls[2]?.[1]).toBeUndefined();
    expect(loadSessionTimelinePage.mock.calls[3]?.[1]).toEqual(historyCursor(20n));
    expect(fixture.container.textContent).not.toContain("That message is no longer available in the task timeline.");
    stalePage.resolve({ items: [], nextBeforeCursor: historyCursor(9n) });
    await act(async () => { await Promise.resolve(); });
    await fixture.dispose();
  });

  it("allows the final budgeted history page and rejects only the next request", () => {
    const search = {
      key: "message-link",
      seenCursors: new Set<string>(),
      pageRequests: 255,
      lastCursor: historyCursor(10n)
    };
    expect(reserveMessageDeepLinkHistoryPage(search, historyCursor(9n))).toBe(true);
    expect(search.pageRequests).toBe(256);
    expect(reserveMessageDeepLinkHistoryPage(search, historyCursor(8n))).toBe(false);
    expect(search.pageRequests).toBe(256);
  });

  it("acknowledges a repeated same-hash delivery only after a new navigation occurrence commits", async () => {
    window.history.replaceState(window.history.state, "", "#/settings/providers");
    let navigateListener: ((delivery: JokoDesktopDeepLinkDelivery) => void) | undefined;
    const acknowledge = vi.fn(async () => true);
    Object.defineProperty(window, "jokoDesktop", {
      configurable: true,
      value: {
        platform: "win32",
        capabilities: ["navigation.deepLinks"],
        applicationMenu: {
          configure: vi.fn(async () => undefined),
          onCommand: vi.fn(() => vi.fn())
        },
        selectionContextMenu: {
          setLocale: vi.fn(async () => undefined),
          onAddToChat: vi.fn(() => vi.fn())
        },
        setTrayIcon: vi.fn(async () => undefined),
        deepLinks: {
          takePending: vi.fn(async () => undefined),
          acknowledge,
          onNavigate: vi.fn((listener: (delivery: JokoDesktopDeepLinkDelivery) => void) => {
            navigateListener = listener;
            return vi.fn();
          })
        }
      } as unknown as JokoDesktopApi
    });
    const navigate = vi.fn<AppController["navigate"]>();
    const initial = {
      ...connectedState({ route: { kind: "settings" } }),
      navigationRevision: 7
    };
    const fixture = renderApp(initial, { navigate });
    await fixture.render();

    await act(async () => navigateListener?.(delivery(3, { kind: "settings", section: "providers" })));
    expect(navigate).toHaveBeenCalledWith(
      { kind: "settings" },
      expect.objectContaining({ exactHash: "#/settings/providers", isCurrent: expect.any(Function) })
    );
    expect(acknowledge).not.toHaveBeenCalled();

    await fixture.render({ ...initial, navigationRevision: 8 });
    await act(async () => {
      await vi.waitFor(() => expect(acknowledge).toHaveBeenCalledExactlyOnceWith({
        documentOccurrence: "document-one",
        deliveryOccurrence: 3
      }));
    });
    await fixture.dispose();
  });

  it("acknowledges only the newest portable delivery after its import surface commits", async () => {
    let navigateListener: ((delivery: JokoDesktopDeepLinkDelivery) => void) | undefined;
    const acknowledge = vi.fn(async () => true);
    Object.defineProperty(window, "jokoDesktop", {
      configurable: true,
      value: {
        platform: "win32",
        capabilities: ["navigation.deepLinks"],
        applicationMenu: {
          configure: vi.fn(async () => undefined),
          onCommand: vi.fn(() => vi.fn())
        },
        selectionContextMenu: {
          setLocale: vi.fn(async () => undefined),
          onAddToChat: vi.fn(() => vi.fn())
        },
        setTrayIcon: vi.fn(async () => undefined),
        deepLinks: {
          takePending: vi.fn(async () => undefined),
          acknowledge,
          onNavigate: vi.fn((listener: (delivery: JokoDesktopDeepLinkDelivery) => void) => {
            navigateListener = listener;
            return vi.fn();
          })
        }
      } as unknown as JokoDesktopApi
    });
    const fixture = renderApp(connectedState({ route: { kind: "settings" } }));
    await fixture.render();

    const first = {
      documentOccurrence: "portable-document",
      deliveryOccurrence: 4,
      navigation: { kind: "portable" }
    } satisfies JokoDesktopDeepLinkDelivery;
    await act(async () => {
      navigateListener?.(first);
      expect(fixture.container.querySelector('[role="alertdialog"]')).toBeNull();
      expect(acknowledge).not.toHaveBeenCalled();
    });
    expect(fixture.container.querySelector('[role="alertdialog"]')?.textContent).toContain("Import task");
    expect(acknowledge).toHaveBeenCalledExactlyOnceWith({
      documentOccurrence: "portable-document",
      deliveryOccurrence: 4
    });

    acknowledge.mockClear();
    const older = {
      documentOccurrence: "portable-document",
      deliveryOccurrence: 5,
      navigation: { kind: "portable" }
    } satisfies JokoDesktopDeepLinkDelivery;
    const newer = {
      documentOccurrence: "portable-document",
      deliveryOccurrence: 6,
      navigation: { kind: "portable" }
    } satisfies JokoDesktopDeepLinkDelivery;
    await act(async () => {
      navigateListener?.(older);
      navigateListener?.(newer);
      expect(acknowledge).not.toHaveBeenCalled();
    });
    expect(fixture.container.querySelector('[role="alertdialog"]')?.textContent).toContain("Import task");
    expect(acknowledge).toHaveBeenCalledExactlyOnceWith({
      documentOccurrence: "portable-document",
      deliveryOccurrence: 6
    });
    await fixture.dispose();
  });

  it("keeps an older route fenced when portable wins inside the controller leave gate", async () => {
    let navigateListener: ((delivery: JokoDesktopDeepLinkDelivery) => void) | undefined;
    const acknowledge = vi.fn(async () => true);
    const controllerGate = deferred<void>();
    const committed = vi.fn();
    let routeSignal: AbortSignal | undefined;
    const navigate = vi.fn<AppController["navigate"]>((route, options) => {
      routeSignal = options?.signal;
      void controllerGate.promise.then(() => {
        if (options?.isCurrent?.() !== false) committed(route);
      });
    });
    Object.defineProperty(window, "jokoDesktop", {
      configurable: true,
      value: desktopDeepLinkApi((listener) => { navigateListener = listener; }, acknowledge)
    });
    const fixture = renderApp(connectedState({
      route: { kind: "files", sessionId: "task-a", file: "notes.md" },
      sessions: [session("task-a")]
    }), { navigate });
    await fixture.render();
    await act(async () => navigateListener?.(delivery(7, { kind: "settings", section: "providers" })));
    expect(navigate).toHaveBeenCalledOnce();
    expect(routeSignal?.aborted).toBe(false);

    await act(async () => navigateListener?.(delivery(8, { kind: "portable" })));
    expect(routeSignal?.aborted).toBe(true);
    await act(async () => controllerGate.resolve(undefined));
    await act(async () => { await Promise.resolve(); });

    expect(committed).not.toHaveBeenCalled();
    expect(fixture.container.querySelector('[role="alertdialog"]')?.textContent).toContain("Import task");
    expect(acknowledge).toHaveBeenCalledExactlyOnceWith({
      documentOccurrence: "document-one",
      deliveryOccurrence: 8
    });
    await fixture.dispose();
  });

  it("consumes only the notification whose exact file-leave prompt was cancelled", async () => {
    let navigateListener: ((delivery: JokoDesktopDeepLinkDelivery) => void) | undefined;
    const acknowledge = vi.fn(async () => true);
    const navigate = vi.fn<AppController["navigate"]>();
    Object.defineProperty(window, "jokoDesktop", {
      configurable: true,
      value: desktopDeepLinkApi(listener => { navigateListener = listener; }, acknowledge)
    });
    const route = { kind: "files", sessionId: "task-a", file: "notes.md" } as const;
    window.history.replaceState(window.history.state, "", "#/files/task-a?file=notes.md");
    const fixture = renderApp(connectedState({ route, sessions: [session("task-a")] }), { navigate });
    await fixture.render();

    await act(async () => navigateListener?.(delivery(11, { kind: "session", sessionId: "task-b" })));
    await act(async () => navigateListener?.(delivery(12, { kind: "session", sessionId: "task-c" })));
    const first = navigate.mock.calls[0]?.[1];
    const latest = navigate.mock.calls[1]?.[1];
    expect(first?.signal?.aborted).toBe(true);
    expect(latest?.signal?.aborted).toBe(false);
    await act(async () => first?.onWorkspaceLeaveCancel?.());
    expect(acknowledge).not.toHaveBeenCalled();

    await act(async () => latest?.onWorkspaceLeaveCancel?.());
    expect(acknowledge).toHaveBeenCalledExactlyOnceWith({ documentOccurrence: "document-one", deliveryOccurrence: 12 });
    expect(window.location.hash).toBe("#/files/task-a?file=notes.md");
    await fixture.dispose();
  });

  it("lets only the newest controller-gated route delivery commit and acknowledge", async () => {
    let navigateListener: ((delivery: JokoDesktopDeepLinkDelivery) => void) | undefined;
    const acknowledge = vi.fn(async () => true);
    const controllerGates = [deferred<void>(), deferred<void>()] as const;
    const committed = vi.fn((route: Parameters<AppController["navigate"]>[0], exactHash: string | undefined) => {
      if (exactHash !== undefined) window.location.hash = exactHash;
    });
    const navigate = vi.fn<AppController["navigate"]>((route, options) => {
      const gate = controllerGates[navigate.mock.calls.length - 1];
      void gate?.promise.then(() => {
        if (options?.isCurrent?.() !== false) committed(route, options?.exactHash);
      });
    });
    Object.defineProperty(window, "jokoDesktop", {
      configurable: true,
      value: desktopDeepLinkApi((listener) => { navigateListener = listener; }, acknowledge)
    });
    const initial = connectedState({
      route: { kind: "files", sessionId: "task-a", file: "notes.md" },
      sessions: [session("task-a")]
    });
    const fixture = renderApp(initial, { navigate });
    await fixture.render();
    await act(async () => navigateListener?.(delivery(9, { kind: "settings", section: "general" })));
    await act(async () => navigateListener?.(delivery(10, { kind: "settings", section: "providers" })));
    expect(navigate).toHaveBeenCalledTimes(2);

    await act(async () => controllerGates[0].resolve(undefined));
    expect(committed).not.toHaveBeenCalled();
    await act(async () => controllerGates[1].resolve(undefined));
    expect(committed).toHaveBeenCalledExactlyOnceWith({ kind: "settings" }, "#/settings/providers");
    expect(acknowledge).not.toHaveBeenCalled();

    await fixture.render({
      ...connectedState({ route: { kind: "settings" }, sessions: [session("task-a")] }),
      navigationRevision: 1
    });
    await vi.waitFor(() => expect(acknowledge).toHaveBeenCalledExactlyOnceWith({
      documentOccurrence: "document-one",
      deliveryOccurrence: 10
    }));
    await fixture.dispose();
  });

  it("retires an uncommitted portable surface when a newer route wins", async () => {
    let navigateListener: ((delivery: JokoDesktopDeepLinkDelivery) => void) | undefined;
    const acknowledge = vi.fn(async () => true);
    const navigate = vi.fn<AppController["navigate"]>((_route, options) => {
      if (options?.exactHash !== undefined) window.location.hash = options.exactHash;
    });
    Object.defineProperty(window, "jokoDesktop", {
      configurable: true,
      value: desktopDeepLinkApi((listener) => { navigateListener = listener; }, acknowledge)
    });
    const initial = connectedState({ route: { kind: "settings" } });
    const fixture = renderApp(initial, { navigate });
    await fixture.render();

    await act(async () => {
      navigateListener?.(delivery(11, { kind: "portable" }));
      navigateListener?.(delivery(12, { kind: "settings", section: "providers" }));
    });
    expect(fixture.container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(acknowledge).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledExactlyOnceWith(
      { kind: "settings" },
      expect.objectContaining({ exactHash: "#/settings/providers", isCurrent: expect.any(Function) })
    );

    await fixture.render({ ...initial, navigationRevision: 1 });
    await vi.waitFor(() => expect(acknowledge).toHaveBeenCalledExactlyOnceWith({
      documentOccurrence: "document-one",
      deliveryOccurrence: 12
    }));
    await fixture.dispose();
  });

  it("keeps a task notification pending across renderer recovery until its original timeline is mounted and ready", async () => {
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("timeline") ? 600 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("timeline") ? 720 : 0;
    });
    const route = { kind: "session", sessionId: "task-b", profileId: "profile-a", serverId: "server-a" } as const;
    const task = session(route.sessionId);
    const starting = connectedState({ route: { kind: "settings" } });
    const disconnected: ControllerState = { ...starting, connectionState: "disconnected", activeProfile: undefined };
    const firstDelivery = delivery(15, route);
    const reopenedDelivery = { ...firstDelivery, documentOccurrence: "reopened-document", deliveryOccurrence: 16 };
    const acknowledge = vi.fn(async () => true);
    const navigate = vi.fn<AppController["navigate"]>((_route, options) => {
      if (options?.exactHash !== undefined) window.history.replaceState(null, "", options.exactHash);
    });
    let onNavigate: ((value: JokoDesktopDeepLinkDelivery) => void) | undefined;
    const api = desktopDeepLinkApi(listener => { onNavigate = listener; }, acknowledge);
    Object.defineProperty(window, "jokoDesktop", { configurable: true, value: api });
    const first = renderApp(disconnected, { navigate });
    await first.render();
    await act(async () => onNavigate?.(firstDelivery));
    expect(navigate).toHaveBeenCalledWith(route, expect.objectContaining({ exactHash: "#/tasks/task-b?profile=profile-a&server=server-a" }));
    await first.render({ ...disconnected, route, navigationRevision: 1 });
    expect(acknowledge).not.toHaveBeenCalled();
    expect(first.container.querySelector('.timeline[data-timeline-session-id="task-b"]')).toBeNull();
    await first.dispose();

    window.history.replaceState(null, "", "/");
    Object.defineProperty(window, "jokoDesktop", { configurable: true, value: {
      ...api, deepLinks: { ...api.deepLinks, takePending: vi.fn(async () => reopenedDelivery) }
    } });
    const history = deferred<Awaited<ReturnType<AppController["loadSessionTimelinePage"]>>>();
    const loadSessionTimelinePage = vi.fn<AppController["loadSessionTimelinePage"]>(() => history.promise);
    const reopened = renderApp(disconnected, { navigate, loadSessionTimelinePage });
    await reopened.render();
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledTimes(2));
    const connected = connectedState({ route, sessions: [task] });
    await reopened.render({ ...connected, navigationRevision: 1 });
    expect(loadSessionTimelinePage).toHaveBeenCalledWith(task.id, undefined, 240);
    expect(acknowledge).not.toHaveBeenCalled();
    const text = "Recovered notification task body";
    await act(async () => history.resolve({ items: [timelineItem(text)] }));
    expect(reopened.container.querySelector('.timeline[data-timeline-session-id="task-b"]')?.textContent).toContain(text);
    expect(acknowledge).toHaveBeenCalledExactlyOnceWith({ documentOccurrence: "reopened-document", deliveryOccurrence: 16 });
    await reopened.dispose();
  });

  it("delivers a desktop group notification from a fresh page and returns to the original message only on this connection", async () => {
    const initial = connectedState({ route: { kind: "settings" } });
    const state = { ...initial, connectionGeneration: 7, preferences: { ...initial.preferences, sessionNotificationsEnabled: true } };
    const room = create(wire.PartnerNetworkRoomSchema, { id: "room", name: "Team", selfId: "me", hostServerId: "server-a",
      hostOrigin: "http://127.0.0.1", state: "active", availability: "available", notifications: { mode: "all" }, revision: 1n,
      members: [{ id: "me", name: "Me", kind: "human", role: "owner", state: "joined" }] });
    const listPartnerNetwork = vi.fn(async () => create(wire.ListPartnerNetworkResponseSchema, { rooms: [room] }));
    const message = { id: "message", sequence: 311n, text: "Original words", authorName: "Peer", authorId: "peer" };
    const getPartnerNetwork = vi.fn(async (request: MessageInitShape<typeof wire.GetPartnerNetworkRequestSchema>) =>
      create(wire.GetPartnerNetworkResponseSchema, { snapshot: request.history
        ? { room, history: { anchorSequence: 311n, entries: [{ message }] } }
        : { room, readingAfterSequence: request.afterSequence, messages: [message] } }));
    const partnerNetwork = { listPartnerNetwork, getPartnerNetwork, recordViewedRoom: vi.fn(async () => {}) } as unknown as AppController["partnerNetwork"];
    const groupMessage = { kind: "groupMessage", groupId: "network:host:room", profileId: "profile-a", serverId: "server-a",
      deviceId: "device-a", connectionGeneration: 7, messageId: "message", sequence: "311", threadRootId: "" } as const;
    let receive: ((value: JokoDesktopDeepLinkDelivery) => void) | undefined;
    const notify = vi.fn(async () => {}), acknowledge = vi.fn(async () => true);
    const api = desktopDeepLinkApi(listener => { receive = listener; }, acknowledge);
    const navigate = vi.fn<AppController["navigate"]>((_route, options) => {
      if (options?.exactHash) window.history.replaceState(null, "", options.exactHash);
    });
    Object.defineProperty(window, "jokoDesktop", { configurable: true, value: {
      ...api, notify, capabilities: ["navigation.deepLinks", "notifications.session"]
    } });
    const app = renderApp(state, { navigate, partnerNetwork, listPartners: async () => ({ partners: [],
      directory: { revision: 1n, activeCount: 0, archivedCount: 0, errorCount: 0, updatedAt: 0, templates: [] } }) });
    await app.render();
    expect(listPartnerNetwork).toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    room.latestSequence = 311n; room.revision++; room.unreadCount = 1n;
    room.notifications!.alerts.push(create(wire.PartnerNetworkAlertSchema, { sequence: 311n, messageId: "message" }));
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(notify).toHaveBeenCalledExactlyOnceWith({ title: "Joko · Team", body: "Peer: Original words", navigation: groupMessage });
    await act(async () => { receive!(delivery(1, { ...groupMessage, connectionGeneration: 6 })); });
    expect(navigate).not.toHaveBeenCalled();
    expect(acknowledge).toHaveBeenCalledWith({ documentOccurrence: "document-one", deliveryOccurrence: 1 });
    await act(async () => { receive!(delivery(2, groupMessage)); });
    const route = { kind: "partners", profileId: "profile-a", groupId: groupMessage.groupId, groupMessage } as const;
    expect(navigate).toHaveBeenCalledWith(route, expect.objectContaining({ exactHash: "#/partners/groups/network%3Ahost%3Aroom" }));
    getPartnerNetwork.mockClear();
    await app.render({ ...state, navigationRevision: 1, route });
    expect(getPartnerNetwork).toHaveBeenCalledWith(expect.objectContaining({ afterSequence: 310n }), expect.anything());
    expect(app.container.querySelector(".partner-network-thread-target")?.textContent).toContain("Original words");
    expect(acknowledge).toHaveBeenCalledWith({ documentOccurrence: "document-one", deliveryOccurrence: 2 });
  });

  it("keeps the newest delivery and sends notifications with an exact machine route", async () => {
    let navigateListener: ((delivery: JokoDesktopDeepLinkDelivery) => void) | undefined;
    const pending = deferred<JokoDesktopDeepLinkDelivery | undefined>();
    const acknowledge = vi.fn(async () => true);
    const notify = vi.fn(async () => undefined);
    const navigate = vi.fn<AppController["navigate"]>((_route, options) => {
      if (options?.exactHash !== undefined) window.location.hash = options.exactHash;
    });
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    Object.defineProperty(window, "jokoDesktop", {
      configurable: true,
      value: {
        platform: "win32",
        capabilities: ["navigation.deepLinks", "notifications.session"],
        applicationMenu: {
          configure: vi.fn(async () => undefined),
          onCommand: vi.fn(() => vi.fn())
        },
        selectionContextMenu: {
          setLocale: vi.fn(async () => undefined),
          onAddToChat: vi.fn(() => vi.fn())
        },
        setTrayIcon: vi.fn(async () => undefined),
        notify,
        deepLinks: {
          takePending: vi.fn(() => pending.promise),
          acknowledge,
          onNavigate: vi.fn((listener: (delivery: JokoDesktopDeepLinkDelivery) => void) => {
            navigateListener = listener;
            return vi.fn();
          })
        }
      } as unknown as JokoDesktopApi
    });
    const baselineTask = session("task-a");
    const baseline = connectedState({
      route: { kind: "session", sessionId: "missing-task" },
      sessions: [baselineTask]
    });
    const fixture = renderApp(baseline, { navigate });
    await fixture.render();
    expect(navigateListener).toBeTypeOf("function");

    const newer = delivery(2, { kind: "settings", section: "providers" });
    const older = delivery(1, { kind: "settings", section: "general" });
    await act(async () => {
      navigateListener?.(newer);
      pending.resolve(older);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(window.location.hash).toBe("#/settings/providers");
    expect(navigate).toHaveBeenCalledWith(
      { kind: "settings" },
      expect.objectContaining({ exactHash: "#/settings/providers", isCurrent: expect.any(Function) })
    );
    expect(navigate.mock.calls.filter(([, options]) => options?.exactHash === "#/settings/providers")).toHaveLength(1);
    expect(acknowledge).not.toHaveBeenCalled();

    await fixture.render({
      ...connectedState({ route: { kind: "settings" }, sessions: [baselineTask] }),
      navigationRevision: 1
    });
    await act(async () => {
      await vi.waitFor(() => expect(acknowledge).toHaveBeenCalledExactlyOnceWith({
        documentOccurrence: "document-one",
        deliveryOccurrence: 2
      }));
    });

    await fixture.render(connectedState({
      route: baseline.route,
      sessions: [session("task-a", attention("done", 4n))]
    }));
    expect(notify).toHaveBeenCalledWith({
      title: "Joko · Task task-a",
      body: "Task finished",
      navigation: { kind: "session", profileId: "profile-a", sessionId: "task-a" }
    });
    await fixture.dispose();
  });

  it("projects a long controlled Schedule name into one valid native notification title", async () => {
    const notify = vi.fn<JokoDesktopApi["notify"]>(async () => undefined);
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    Object.defineProperty(window, "jokoDesktop", {
      configurable: true,
      value: {
        platform: "win32",
        capabilities: ["notifications.session"],
        applicationMenu: {
          configure: vi.fn(async () => undefined),
          onCommand: vi.fn(() => vi.fn())
        },
        selectionContextMenu: {
          setLocale: vi.fn(async () => undefined),
          onAddToChat: vi.fn(() => vi.fn())
        },
        setTrayIcon: vi.fn(async () => undefined),
        notify
      } as unknown as JokoDesktopApi
    });
    const longName = `Nightly\u0000${"🔎 review ".repeat(32)}`;
    const running = schedule(scheduleRun("schedule-run", "running"), longName);
    const fixture = renderApp(connectedState({
      route: { kind: "settings" },
      schedules: [running]
    }));
    await fixture.render();
    expect(notify).not.toHaveBeenCalled();

    const completed = schedule(scheduleRun("schedule-run", "completed", { finishedAt: 20 }), longName);
    await fixture.render(connectedState({ route: { kind: "settings" }, schedules: [completed] }));
    await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
    const title = notify.mock.calls[0]?.[0].title;
    expect(title).toHaveLength(160);
    expect(title).toMatch(/^Joko · /u);
    expect(title).toMatch(/…$/u);
    expect(title).not.toMatch(/[\u0000-\u001f\u007f]/u);

    await fixture.render(connectedState({ route: { kind: "settings" }, schedules: [completed] }));
    expect(notify).toHaveBeenCalledOnce();
    await fixture.dispose();
  });

  it("rechecks the real controller navigation owner after its asynchronous leave gate", async () => {
    vi.spyOn(LocalState, "open").mockResolvedValue({
      taskTeams: emptyTaskTeams, listProfiles: async () => [],
      listMachineCaches: async () => [],
      readPreferences: async () => DEFAULT_UI_PREFERENCES
    } as unknown as LocalState);
    window.history.replaceState(window.history.state, "", "#/files/task-a?file=notes.md");
    let current!: AppController;
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    function ControllerProbe(): null {
      current = useAppController();
      return null;
    }
    const choice = deferred<void>();
    const prompt = vi.fn();
    const unregisterGate = registerWorkspaceDocumentLeaveGate(async ({ onCancel }) => {
      prompt();
      await choice.promise;
      onCancel?.();
      return false;
    });
    const documentRegistration = workspaceDocumentController.register({
      identity: { sessionId: "task-a", workspaceId: "task-files", path: "notes.md" },
      isDirty: () => true,
      save: async () => false,
      discard: vi.fn()
    });
    try {
      await act(async () => { root.render(createElement(ControllerProbe)); });
      await vi.waitFor(() => expect(current.state.ready).toBe(true));
      expect(current.state.route).toEqual({ kind: "files", sessionId: "task-a", file: "notes.md" });
      const navigationRevision = current.state.navigationRevision;
      let ownerCurrent = true;
      const onWorkspaceLeaveCancel = vi.fn();
      await act(async () => {
        current.navigate({ kind: "settings" }, { isCurrent: () => ownerCurrent, onWorkspaceLeaveCancel });
        await Promise.resolve();
        expect(prompt).toHaveBeenCalledOnce();
        ownerCurrent = false;
        choice.resolve(undefined);
      });
      expect(onWorkspaceLeaveCancel).not.toHaveBeenCalled();
      expect(current.state.route).toEqual({ kind: "files", sessionId: "task-a", file: "notes.md" });
      expect(current.state.navigationRevision).toBe(navigationRevision);
      expect(window.location.hash).toBe("#/files/task-a?file=notes.md");

      await act(async () => {
        current.navigate({ kind: "settings" }, { onWorkspaceLeaveCancel });
      });
      expect(onWorkspaceLeaveCancel).toHaveBeenCalledOnce();
      expect(current.state.navigationRevision).toBe(navigationRevision);
      expect(window.location.hash).toBe("#/files/task-a?file=notes.md");
    } finally {
      unregisterGate();
      documentRegistration.unregister();
      await act(async () => { root.unmount(); });
      host.remove();
    }
  });

  it("restores the exact prior hash when a same-route handoff is retired before hashchange", async () => {
    vi.spyOn(LocalState, "open").mockResolvedValue({
      taskTeams: emptyTaskTeams, listProfiles: async () => [],
      listMachineCaches: async () => [],
      readPreferences: async () => DEFAULT_UI_PREFERENCES
    } as unknown as LocalState);
    window.history.replaceState(window.history.state, "", "#/settings/general");
    let current!: AppController;
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    function ControllerProbe(): null {
      current = useAppController();
      return null;
    }
    try {
      await act(async () => { root.render(createElement(ControllerProbe)); });
      await vi.waitFor(() => expect(current.state.ready).toBe(true));
      const navigationRevision = current.state.navigationRevision;
      const occurrence = new AbortController();
      await act(async () => {
        current.navigate(
          { kind: "settings" },
          { exactHash: "#/settings/providers", signal: occurrence.signal }
        );
        expect(window.location.hash).toBe("#/settings/providers");
        occurrence.abort();
        await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
      });

      expect(window.location.hash).toBe("#/settings/general");
      expect(current.state.route).toEqual({ kind: "settings" });
      expect(current.state.navigationRevision).toBe(navigationRevision);
    } finally {
      await act(async () => { root.unmount(); });
      host.remove();
    }
  });
});

async function pressTaskShortcut(slot: number): Promise<void> {
  const isMac = currentAppShortcutPlatform() === "darwin";
  const event = new KeyboardEvent("keydown", { key: String(slot), code: `Digit${slot}`, bubbles: true,
    cancelable: true, metaKey: isMac, ctrlKey: !isMac });
  await act(async () => document.body.dispatchEvent(event));
  expect(event.defaultPrevented).toBe(true);
}

function renderApp(
  initialState: ControllerState,
  methods: Partial<AppController> = {}
) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = async (state = initialState): Promise<void> => {
    const controller = {
      state,
      navigate: vi.fn(),
      refreshMachines: vi.fn(async () => undefined),
      partnerGroupApi: () => undefined,
      probeRuntimeActivity: vi.fn(async () => ({ state: "idle" as const })),
      setMachineSelection: vi.fn(async () => undefined),
      setNavigationOpen: vi.fn(async () => undefined),
      setNavigationLayout: vi.fn(async () => undefined),
      resetLayoutPreferences: vi.fn(async () => undefined),
      refreshProviderModels: vi.fn(async () => undefined),
      loadSessionTimelinePage: vi.fn(async () => ({ items: [] })),
      getPortableReplacementCleanup: vi.fn(async () => undefined),
      ...methods
    } as unknown as AppController;
    await act(async () => { root.render(createElement(AppWithController, { controller })); });
  };
  const dispose = async (): Promise<void> => {
    renderedApps.delete(dispose);
    await act(async () => { root.unmount(); });
    container.remove();
  };
  renderedApps.add(dispose);
  return { container, render, dispose };
}

function connectedState(options: {
  readonly route: ControllerState["route"];
  readonly sessions?: readonly SessionView[];
  readonly schedules?: readonly ScheduleView[];
}): ControllerState {
  return {
    ready: true,
    connectionState: "connected",
    connectionGeneration: 1,
    profiles: [{ id: "profile-a", deviceId: "device-a", serverId: "server-a", name: "Local", origin: "http://127.0.0.1" }],
    machineCaches: [],
    machinePresenceByProfile: {},
    activeProfile: { id: "profile-a", deviceId: "device-a", serverId: "server-a", name: "Local", origin: "http://127.0.0.1" },
    discoveredNodes: [],
    discoveryState: "idle",
    managedOrchestratorStatus: undefined,
    automaticConnectionAvailable: true,
    snapshot: {
      ...emptySnapshot(),
      revision: 1n,
      sessions: options.sessions ?? [],
      schedules: options.schedules ?? []
    },
    route: options.route,
    navigationRevision: 0,
    preferences: DEFAULT_UI_PREFERENCES,
    systemLocale: "en",
    effectiveLocale: "en",
    extensionNotifications: []
  };
}

function session(id: string, value?: SessionAttentionView): SessionView {
  return {
    id,
    backendId: "backend",
    targetId: "target",
    name: `Task ${id}`,
    state: "idle",
    pinned: false,
    archived: false,
    generation: 3n,
    fastMode: false,
    permissionMode: "ask",
    planMode: false,
    ...(value === undefined ? {} : { attention: value }),
    updatedAt: 1
  };
}

function schedule(history: ScheduleRunHistoryView, name: string): ScheduleView {
  return {
    id: "schedule-one",
    name,
    source: "user",
    backendId: "backend",
    targetId: "target",
    sessionMode: "fresh",
    enabled: true,
    kind: "manual",
    expression: "",
    timezone: "UTC",
    inputText: "Inspect",
    executionMode: "agent",
    permissionMode: "ask",
    planMode: false,
    useWorktree: false,
    refreshWorktreeRemote: false,
    extraDirectoryIds: [],
    silentWhenIdle: false,
    notifyDesktop: true,
    overlapPolicy: "queue",
    misfirePolicy: "runOnce",
    unreadRunCount: 0,
    history: [history]
  };
}

function scheduleRun(
  id: string,
  state: ScheduleRunHistoryView["state"],
  extra: Partial<ScheduleRunHistoryView> = {}
): ScheduleRunHistoryView {
  return {
    id,
    runId: id,
    sessionId: "session-one",
    state,
    scheduledAt: 10,
    triggeredAt: 10,
    zeroCost: true,
    costAttribution: "zero",
    ...extra
  };
}

function attention(kind: SessionAttentionView["kind"], sequence: bigint): SessionAttentionView {
  const cursor = (value: bigint) => ({ opaqueToken: `cursor-${value}`, sequence: value, generation: 3n });
  return {
    kind,
    unread: true,
    subjectCursor: cursor(sequence - 1n),
    attentionCursor: cursor(sequence),
    readThroughCursor: cursor(sequence - 1n),
    updatedAt: Number(sequence)
  };
}

function historyCursor(sequence: bigint): TimelineHistoryCursorView {
  return { opaqueToken: `history-${sequence}`, sequence, generation: 3n };
}

function timelineItem(id: string): TimelineItemView {
  return { id, sequence: 1n, kind: "assistant", createdAt: 1, text: id };
}

function delivery(
  deliveryOccurrence: number,
  navigation: JokoDesktopDeepLinkNavigation
): JokoDesktopDeepLinkDelivery {
  return { documentOccurrence: "document-one", deliveryOccurrence, navigation };
}

function taskLinkClipboard() {
  const previous = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
  const read = vi.fn();
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText, read, readText: read } });
  return { writeText, read, restore: () => {
    if (previous) Object.defineProperty(navigator, "clipboard", previous);
    else Reflect.deleteProperty(navigator, "clipboard");
  } };
}

async function editTaskTitle(title: string): Promise<HTMLFormElement> {
  const editor = document.querySelector<HTMLInputElement>(".rename-session input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(editor, title);
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return editor.form!;
}

function taskWindowShortcutFixture(id: "open-task-new-window" | "copy-session-link" | "rename-task" | "focus-composer" = "open-task-new-window") {
  const open = vi.fn<JokoDesktopApi["sessionWindows"]["open"]>().mockResolvedValue({ opened: true });
  Object.defineProperty(window, "jokoDesktop", { configurable: true, value: {
    ...desktopDeepLinkApi(vi.fn(), async () => true), sessionWindows: { open },
    capabilities: id === "rename-task" || id === "focus-composer" ? [] : id === "copy-session-link" ? ["navigation.deepLinks"] : ["navigation.deepLinks", "session.windows"]
  } });
  const base = connectedState({ route: { kind: "session", sessionId: "task-a" },
    sessions: [session("task-a"), { ...session("task-b"), generation: 8n }] });
  const profile = { ...base.activeProfile!, serverId: "task-window-shortcut-test" };
  const state: ControllerState = { ...base, profiles: [profile], activeProfile: profile,
    machinePresenceByProfile: { [profile.id]: "current" }, snapshot: { ...base.snapshot, generation: 5n,
      backends: id === "focus-composer" ? [{ id: "backend", name: "Pi", version: "1", health: "healthy",
        capabilities: new Map([["input.text", { name: "input.text", supported: true, options: [] }]]) }] : base.snapshot.backends },
    preferences: { ...base.preferences, appShortcutOverrides: {
      [id]: { code: "KeyG", ctrl: true, shift: true, alt: false, meta: false }
    } } };
  const press = (target: HTMLElement, extra: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent("keydown", { code: "KeyG", key: "G", bubbles: true, cancelable: true,
      ctrlKey: true, shiftKey: true, ...extra });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  };
  return { state, open, press };
}

function desktopDeepLinkApi(
  subscribe: (listener: (delivery: JokoDesktopDeepLinkDelivery) => void) => void,
  acknowledge: (acknowledgement: JokoDesktopDeepLinkAcknowledgement) => Promise<boolean>
): JokoDesktopApi {
  return {
    platform: "win32",
    capabilities: ["navigation.deepLinks"],
    applicationMenu: {
      configure: vi.fn(async () => undefined),
      onCommand: vi.fn(() => vi.fn())
    },
    selectionContextMenu: {
      setLocale: vi.fn(async () => undefined),
      onAddToChat: vi.fn(() => vi.fn())
    },
    setTrayIcon: vi.fn(async () => undefined),
    deepLinks: {
      takePending: vi.fn(async () => undefined),
      acknowledge,
      onNavigate: vi.fn((listener: (delivery: JokoDesktopDeepLinkDelivery) => void) => {
        subscribe(listener);
        return vi.fn();
      })
    }
  } as unknown as JokoDesktopApi;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((accept, decline) => { resolve = accept; reject = decline; });
  return { promise, resolve, reject };
}
