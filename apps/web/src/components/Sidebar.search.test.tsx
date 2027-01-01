// @vitest-environment jsdom

import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { DEFAULT_UI_PREFERENCES } from "../local-state.js";
import { remoteMachineProfileKey } from "../machine-federation.js";
import { DEFAULT_SIDEBAR_OWNER_LAYOUT } from "../sidebar-layout.js";
import { SESSION_SPLIT_DRAG_TYPE } from "./SessionSplitView.js";
import { SESSION_LINK_DRAG_MIME } from "./composer-internal-drop.js";
import { buildPublicTaskLink } from "@joko/contracts";
import {
  isSidebarNewWindowActivation,
  isSidebarPrimaryModifier,
  preventMiddleClickAutoscroll,
  resolveSidebarPlatform,
  sessionTaskLink,
  sidebarNewWindowShortcutLabel
} from "../session-window-navigation.js";
import { emptySnapshot, type AppSnapshot, type FederatedSessionMessageSearchOutcome, type FederatedSessionMessageSearchPage, type SessionMessageSearchMatchView } from "../model.js";
import { Sidebar, type SidebarProps } from "./Sidebar.js";
import type { Translator } from "./types.js";

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

const roots: Root[] = [];
const originalScrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");

beforeAll(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn()
  });
});

afterAll(() => {
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  if (originalScrollIntoView === undefined) Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  else Object.defineProperty(HTMLElement.prototype, "scrollIntoView", originalScrollIntoView);
});

afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe("Sidebar progressive conversation search", () => {
  it("retries a failed task list in place, keeping project search and returning keyboard focus", async () => {
    vi.useFakeTimers();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      let failed = false;
      function Groups() {
        if (failed) throw new Error("sensitive group details");
        return <button type="button" className="test-group">Group</button>;
      }
      const onNavigate = vi.fn();
      const { container, rerender } = await renderSidebar(async () => [], { onNavigate, groupNavigation: partners => <>{partners}<Groups /></> });
      await lockProjectSearch(container, "Project A");
      await act(async () => vi.advanceTimersByTimeAsync(32));
      const search = container.querySelector<HTMLInputElement>("#conversation-search-input")!;
      const list = container.querySelector(".sidebar__sessions");
      container.querySelector<HTMLButtonElement>(".test-group")!.focus();
      failed = true;
      await rerender({ groupNavigation: partners => <>{partners}<Groups /></> });
      const retry = container.querySelector<HTMLButtonElement>(".sidebar__sessions .sidebar-error button")!;
      expect(document.activeElement).toBe(retry);
      expect(container.textContent).not.toContain("sensitive group details");
      expect(container.querySelector(".sidebar__sessions")).toBe(list);
      expect(container.querySelector("#conversation-search-input")).toBe(search);
      expect(container.querySelector(".conversation-search__project-lock")?.textContent).toContain("Project A");
      expect(container.querySelector(".sidebar__utility button")).not.toBeNull();
      failed = false;
      await act(async () => retry.click());
      expect(container.querySelector(".test-group")).not.toBeNull();
      expect(document.activeElement).toBe(search);
      expect(container.querySelector(".conversation-search__project-lock")?.textContent).toContain("Project A");
      expect(onNavigate).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });

  it("isolates sidebar projection errors, leaves outside focus alone and resets only for another owner or presentation", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const draft = document.body.appendChild(document.createElement("textarea"));
      const { container, snapshot, rerender } = await renderSidebar(async () => []);
      const header = container.querySelector(".sidebar__header");
      const broken: AppSnapshot = {
        ...snapshot,
        get extensions(): AppSnapshot["extensions"] { throw new Error("unavailable extension projection"); }
      };
      draft.focus();
      await rerender({ snapshot: broken });
      expect(container.querySelector(".sidebar-error")).not.toBeNull();
      expect(document.activeElement).toBe(draft);
      await rerender({ snapshot: { ...snapshot, revision: 2n }, route: { kind: "projects" } });
      expect(container.querySelector(".sidebar-error")).not.toBeNull();
      await rerender({ sidebarOwnerId: "another owner" });
      expect(container.querySelector(".sidebar-error")).toBeNull();
      expect(document.activeElement).toBe(draft);
      await rerender({ mode: "rail", width: 78 });
      const railSearch = "[data-rail-search-trigger]";
      container.querySelector<HTMLButtonElement>(railSearch)!.focus();
      await rerender({ snapshot: broken });
      const retry = container.querySelector<HTMLButtonElement>("[aria-label='errorBoundary.sidebarRetry']")!;
      expect(document.activeElement).toBe(retry);
      await rerender({ snapshot });
      await act(async () => retry.click());
      expect(document.activeElement).toBe(container.querySelector(railSearch));
      await rerender({ snapshot: broken });
      await rerender({ snapshot, mode: "expanded", width: 320 });
      expect(container.querySelector(".sidebar-error")).toBeNull();
      expect(container.querySelector(".sidebar__header")).toBe(header);
    } finally {
      errors.mockRestore();
    }
  });

  it("locks project search to current navigation members, preserves the lock on reset, and releases it explicitly", async () => {
    vi.useFakeTimers();
    const onSearchMessages = vi.fn<SidebarProps["onSearchMessages"]>(async () => [
      { ...hit("needle moved in", "moved-in-hit"), sessionId: "moved-in" },
      hit("needle moved out", "moved-out-hit")
    ]);
    const onSearchRemoteMessages = vi.fn<NonNullable<SidebarProps["onSearchRemoteMessages"]>>(async () => []);
    const rendered = await renderSidebar(onSearchMessages, { onSearchRemoteMessages, machineControl: remoteMachineControl() });
    const originalSession = rendered.snapshot.sessions[0]!;
    const originalTarget = rendered.snapshot.targets[0]!;
    const scopedSnapshot = {
      ...rendered.snapshot,
      targets: [originalTarget, { ...originalTarget, id: "target-b", name: "Project B" }],
      sessions: [
        { ...originalSession, projectId: "target-b" },
        { ...originalSession, id: "moved-in", targetId: "target-b", name: "Moved task" }
      ]
    };
    await rendered.rerender({ snapshot: scopedSnapshot });
    await lockProjectSearch(rendered.container, "Project A");
    expect(rendered.container.querySelector(".conversation-search__project-lock")?.textContent).toContain("Project A");
    const projects = rendered.container.querySelector<HTMLFieldSetElement>(".conversation-search-filter__projects");
    expect(projects?.disabled).toBe(true);
    await changeSelect(rendered.container, "archived");
    await act(async () => rendered.container.querySelector<HTMLButtonElement>(".conversation-search-filter__header button")?.click());
    await enterQuery(rendered.container, "needle");
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(onSearchMessages.mock.calls[0]?.[2]).toEqual({ sessionIds: ["moved-in"] });
    expect(onSearchRemoteMessages).not.toHaveBeenCalled();
    expect(rendered.container.textContent).toContain("needle moved in");
    expect(rendered.container.textContent).not.toContain("needle moved out");
    const firstSignal = onSearchMessages.mock.calls[0]?.[3];

    await rendered.rerender({ snapshot: { ...scopedSnapshot, sessions: scopedSnapshot.sessions.map((session) => ({ ...session, updatedAt: 2 })) } });
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(onSearchMessages).toHaveBeenCalledTimes(1);
    await rendered.rerender({ snapshot: { ...scopedSnapshot, sessions: scopedSnapshot.sessions.map((session) => ({ ...session, projectId: "target-b" })) } });
    expect(firstSignal?.aborted).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(onSearchMessages.mock.calls[1]?.[2]).toEqual({ sessionIds: [] });
    expect(rendered.container.textContent).not.toContain("needle moved in");

    const input = rendered.container.querySelector<HTMLInputElement>("#conversation-search-input")!;
    await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(input.value).toBe("");
    expect(projects?.disabled).toBe(true);
    await act(async () => rendered.container.querySelector<HTMLButtonElement>("[aria-label='nav.searchProjectUnlock']")?.click());
    expect(rendered.container.querySelector(".conversation-search__project-lock")).toBeNull();
    expect(projects?.disabled).toBe(false);
    expect(document.activeElement).toBe(input);
    await enterQuery(rendered.container, "global");
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(onSearchMessages.mock.calls.at(-1)?.[2]).toEqual({});
    expect(onSearchRemoteMessages).toHaveBeenCalledTimes(1);
  });

  it.each(["owner", "removed", "archived", "machine"] as const)("clears the project lock and pending query when its %s context changes", async (change) => {
    vi.useFakeTimers();
    const pending = deferred<readonly SessionMessageSearchMatchView[]>();
    const onSearchMessages = vi.fn<SidebarProps["onSearchMessages"]>(() => pending.promise);
    const onSearchRemoteMessages = vi.fn<NonNullable<SidebarProps["onSearchRemoteMessages"]>>(async () => []);
    const control = remoteMachineControl();
    const rendered = await renderSidebar(onSearchMessages, { machineControl: control, onSearchRemoteMessages });
    await lockProjectSearch(rendered.container, "Project A");
    await enterQuery(rendered.container, "needle");
    await act(async () => vi.advanceTimersByTimeAsync(250));
    const signal = onSearchMessages.mock.calls[0]?.[3];
    await rendered.rerender(change === "owner" ? { sidebarOwnerId: "other-owner" }
      : change === "machine" ? { machineControl: { ...control, selection: ["remote-east"] } }
        : { snapshot: { ...rendered.snapshot, targets: change === "removed" ? [] : rendered.snapshot.targets.map((target) => ({ ...target, archived: true })) } });
    expect(signal?.aborted).toBe(true);
    expect(rendered.container.querySelector<HTMLInputElement>("#conversation-search-input")?.value).toBe("");
    expect(rendered.container.querySelector(".conversation-search__project-lock")).toBeNull();
    await act(async () => pending.resolve([hit("stale needle result", "stale")]));
    await act(async () => vi.advanceTimersByTimeAsync(900));
    expect(rendered.container.textContent).not.toContain("stale needle result");
    expect(onSearchMessages).toHaveBeenCalledTimes(1);
    expect(onSearchRemoteMessages).not.toHaveBeenCalled();
  });

  it("shows keyword at 250ms and atomically upgrades to hybrid at 900ms", async () => {
    vi.useFakeTimers();
    const keyword = deferred<readonly SessionMessageSearchMatchView[]>();
    const hybrid = deferred<readonly SessionMessageSearchMatchView[]>();
    const calls: Array<{ readonly mode: "keyword" | "hybrid"; readonly filters: unknown; readonly signal: AbortSignal }> = [];
    const onSearchMessages: SidebarProps["onSearchMessages"] = (_query, mode, filters, signal) => {
      calls.push({ mode, filters, signal });
      return mode === "keyword" ? keyword.promise : hybrid.promise;
    };
    const { container } = await renderSidebar(onSearchMessages);
    await enterQuery(container, "needle");

    await act(async () => vi.advanceTimersByTimeAsync(249));
    expect(calls).toHaveLength(0);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(calls.map((call) => call.mode)).toEqual(["keyword"]);

    await act(async () => keyword.resolve([hit("keyword needle result", "keyword")]));
    expect(container.textContent).toContain("keyword needle result");
    await act(async () => vi.advanceTimersByTimeAsync(649));
    expect(calls.map((call) => call.mode)).toEqual(["keyword"]);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(calls.map((call) => call.mode)).toEqual(["keyword", "hybrid"]);
    expect(calls[0]?.filters).toEqual({});
    expect(calls[1]?.filters).toBe(calls[0]?.filters);

    await act(async () => hybrid.resolve([hit("hybrid needle result", "hybrid")]));
    expect(container.textContent).toContain("hybrid needle result");
    expect(container.textContent).not.toContain("keyword needle result");
  });

  it("keeps a successful keyword page when hybrid fails and aborts superseded generations", async () => {
    vi.useFakeTimers();
    const calls: Array<{ readonly query: string; readonly mode: "keyword" | "hybrid"; readonly signal: AbortSignal }> = [];
    const onSearchMessages: SidebarProps["onSearchMessages"] = (query, mode, _filters, signal) => {
      calls.push({ query, mode, signal });
      if (query === "first") return Promise.resolve([hit("first keyword page", "first")]);
      return mode === "keyword"
        ? Promise.resolve([hit("second keyword page", "second")])
        : Promise.reject(new Error("semantic provider unavailable"));
    };
    const { container } = await renderSidebar(onSearchMessages);
    await enterQuery(container, "first");
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(container.textContent).toContain("first keyword page");
    const firstSignal = calls[0]?.signal;

    await enterQuery(container, "second");
    expect(firstSignal?.aborted).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(container.textContent).toContain("second keyword page");
    await act(async () => vi.advanceTimersByTimeAsync(650));
    expect(calls.filter((call) => call.query === "second").map((call) => call.mode))
      .toEqual(["keyword", "hybrid"]);
    expect(container.textContent).toContain("second keyword page");
    expect(container.textContent).not.toContain("nav.messageSearchFailed");
  });

  it.each([false, true])("keeps the late local keyword page when hybrid fails (failure arrives first: %s)", async (failureFirst) => {
    vi.useFakeTimers();
    const keyword = deferred<readonly SessionMessageSearchMatchView[]>();
    const hybrid = deferred<void>();
    const { container } = await renderSidebar((_query, mode) => mode === "keyword" ? keyword.promise : hybrid.promise.then(() => {
      throw new Error("The result page expired");
    }));
    await enterQuery(container, "needle");
    await act(async () => vi.advanceTimersByTimeAsync(900));
    if (failureFirst) {
      await act(async () => hybrid.resolve(undefined));
      expect(container.textContent).toContain("nav.searchingMessages");
    }
    await act(async () => keyword.resolve([hit("local late keyword needle", "late-keyword")]));
    expect(container.textContent).toContain("local late keyword needle");
    if (!failureFirst) await act(async () => hybrid.resolve(undefined));
    expect(container.textContent).toContain("local late keyword needle");
    expect(container.textContent).not.toContain("nav.messageSearchFailed");
  });

  it("keeps a completed hybrid page when an older local keyword request returns", async () => {
    vi.useFakeTimers();
    const keyword = deferred<readonly SessionMessageSearchMatchView[]>();
    const { container } = await renderSidebar((_query, mode) => mode === "keyword"
      ? keyword.promise : Promise.resolve([hit("local completed hybrid needle", "hybrid")]));
    await enterQuery(container, "needle");
    await act(async () => vi.advanceTimersByTimeAsync(900));
    await act(async () => keyword.resolve([hit("local late keyword needle", "late-keyword")]));
    expect(container.textContent).toContain("local completed hybrid needle");
    expect(container.textContent).not.toContain("local late keyword needle");
  });

  it("reports a local search failure after both search stages fail", async () => {
    vi.useFakeTimers();
    const { container } = await renderSidebar(async () => { throw new Error("Search stage unavailable"); });
    await enterQuery(container, "needle");
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(container.textContent).toContain("nav.searchingMessages");
    expect(container.textContent).not.toContain("nav.messageSearchFailed");
    await act(async () => vi.advanceTimersByTimeAsync(650));
    expect(container.textContent).toContain("nav.messageSearchFailed");
    expect(container.textContent).not.toContain("nav.searchingMessages");
  });

  it.each([
    { sort: "activityDesc", order: ["Needle newer remote", "Needle local", "Needle older remote"] },
    { sort: "activityAsc", order: ["Needle older remote", "Needle local", "Needle newer remote"] }
  ] as const)("renders and activates the same federated order in $sort", async ({ sort, order }) => {
    vi.useFakeTimers();
    const machineControl = remoteMachineControl();
    const cache = machineControl.caches[0]!;
    const task = cache.sessions[0]!;
    const remote = { ...machineControl, caches: [{ ...cache, sessions: [
      { ...task, id: "newer", name: "Needle newer remote", lastActivityAt: 30 },
      { ...task, id: "older", name: "Needle older remote", lastActivityAt: 10 }
    ] }] };
    const rendered = await renderSidebar(async () => [], { machineControl: remote, messageSearchSort: sort });
    await rendered.rerender({
      snapshot: { ...rendered.snapshot, sessions: [{ ...rendered.snapshot.sessions[0]!, name: "Needle local", updatedAt: 20 }] }
    });
    await enterQuery(rendered.container, "needle");
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect([...rendered.container.querySelectorAll("#conversation-search-results [role='option'] .conversation-search-result__title")]
      .map((node) => node.textContent)).toEqual(order);
    await pressSearchKey(rendered.container, "Enter");
    expect(remote.onOpenCachedSession).toHaveBeenCalledExactlyOnceWith(cache.profileId, sort === "activityDesc" ? "newer" : "older", true);
  });

  it("keeps the keyboard selection on the same remote option when local results arrive and disarms a removed option", async () => {
    vi.useFakeTimers();
    const keyword = deferred<readonly SessionMessageSearchMatchView[]>();
    const machineControl = remoteMachineControl();
    const cache = machineControl.caches[0]!;
    const task = cache.sessions[0]!;
    const first = { ...task, id: "first-remote", name: "Needle first remote", lastActivityAt: 30 };
    const selected = { ...task, id: "second-remote", name: "Needle second remote", lastActivityAt: 20 };
    const remote = { ...machineControl, caches: [{ ...cache, sessions: [first, selected] }] };
    const onNavigate = vi.fn();
    const rendered = await renderSidebar(() => keyword.promise, { machineControl: remote, messageSearchSort: "activityDesc", onNavigate });
    const local = { ...rendered.snapshot.sessions[0]!, name: "Needle local", updatedAt: 40 };
    await rendered.rerender({ snapshot: { ...rendered.snapshot, sessions: [local] } });
    await enterQuery(rendered.container, "needle");
    await pressSearchKey(rendered.container, "ArrowDown");
    const input = rendered.container.querySelector<HTMLInputElement>("#conversation-search-input")!;
    const activeLabel = () => document.getElementById(input.getAttribute("aria-activedescendant") ?? "")?.textContent;
    expect(activeLabel()).toContain(selected.name);
    await act(async () => vi.advanceTimersByTimeAsync(250));
    await act(async () => keyword.resolve([]));
    expect(rendered.container.querySelector("#conversation-search-results [role='option']")?.textContent).toContain(local.name);
    expect(activeLabel()).toContain(selected.name);
    await pressSearchKey(rendered.container, "Enter");
    expect(remote.onOpenCachedSession).toHaveBeenCalledExactlyOnceWith(cache.profileId, selected.id, true);

    await rendered.rerender({ machineControl: { ...remote, caches: [{ ...cache, sessions: [first] }] } });
    expect(input.hasAttribute("aria-activedescendant")).toBe(false);
    await pressSearchKey(rendered.container, "Enter");
    expect(remote.onOpenCachedSession).toHaveBeenCalledTimes(1);
    expect(onNavigate).not.toHaveBeenCalled();
    await pressSearchKey(rendered.container, "ArrowDown");
    await pressSearchKey(rendered.container, "Enter");
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith({ kind: "session", sessionId: local.id, openAtLatest: true });
  });

  it("sends one stable typed filter snapshot to both stages and restarts when a filter changes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-24T12:00:00.000Z"));
    const calls: Array<{
      readonly filters: Parameters<SidebarProps["onSearchMessages"]>[2];
      readonly signal: AbortSignal;
    }> = [];
    const onSearchMessages: SidebarProps["onSearchMessages"] = async (_query, _mode, filters, signal) => {
      calls.push({ filters, signal });
      return [];
    };
    const { container } = await renderSidebar(onSearchMessages);
    await changeSelect(container, "archived");
    await changeSelect(container, "backend");
    await changeSelect(container, "7d");
    const project = [...container.querySelectorAll<HTMLLabelElement>(".conversation-search-filter__projects label")]
      .find(label => label.querySelector("span")?.textContent === "Project A")!.querySelector("input")!;
    await act(async () => project.click());
    await enterQuery(container, "needle");

    await act(async () => vi.advanceTimersByTimeAsync(900));
    expect(calls).toHaveLength(2);
    expect(calls[0]?.filters).toEqual({
      sessionIds: ["session-a"],
      backendIds: ["backend"],
      sessionStatus: "archived",
      sessionActivityFrom: Date.parse("2026-08-17T12:00:00.000Z")
    });
    expect(calls[1]?.filters).toBe(calls[0]?.filters);
    const firstSignal = calls[0]?.signal;

    await changeSelect(container, "active");
    expect(firstSignal?.aborted).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(calls[2]?.filters).toEqual(expect.objectContaining({ sessionStatus: "active" }));
  });

  it("filters ordinary and plugin search results by original installation on each paired machine", async () => {
    vi.useFakeTimers();
    const machine = remoteMachineControl();
    const localHits = ["ordinary", "first", "second", "unknown"].map(id => ({
      ...hit(`local ${id} needle`, id), sessionId: id
    }));
    const local = vi.fn<SidebarProps["onSearchMessages"]>(async () => localHits);
    const remoteHit = { ...hit("east plugin needle", "remote-event"), sessionId: "first" };
    const remote = vi.fn<NonNullable<SidebarProps["onSearchRemoteMessages"]>>(async () => [
      remoteSearchPage("east", [remoteHit, { ...hit("unverified needle", "missing"), sessionId: "missing" }])
    ]);
    const rendered = await renderSidebar(local, { machineControl: machine, onSearchRemoteMessages: remote });
    const template = rendered.snapshot.sessions[0]!;
    const first = { ...template, id: "first", name: "Needle first title", taskSource: { extensionId: "reports", installationId: "site-1" } };
    const snapshot = { ...rendered.snapshot, sessions: [
      { ...template, id: "ordinary", taskSource: { extensionId: "", installationId: "" } },
      first,
      { ...template, id: "second", name: "Needle second title", taskSource: { extensionId: "reports", installationId: "site-2" } },
      { ...template, id: "unknown", name: "Needle unknown title" }
    ] };
    const profile = machine.profiles[1]!;
    const live = { profile, epoch: remoteSearchEpochs.east, snapshot: { ...snapshot, sessions: [first] } };
    const { container } = rendered;
    await rendered.rerender({ snapshot, machineControl: { ...machine, liveProjectSources: [live] } });
    await changeSelect(container, "ordinary");
    await enterQuery(container, "needle");
    await act(async () => vi.advanceTimersByTimeAsync(900));
    const results = () => container.querySelector(".conversation-search-popup")!.textContent!;
    expect(local.mock.calls.map(call => call[2].taskSource)).toEqual(["ordinary", "ordinary"]);
    expect(remote.mock.calls.map(call => call[2].taskSource)).toEqual(["ordinary", "ordinary"]);
    expect(results()).toContain("local ordinary needle");
    expect(results()).not.toContain("Needle first title");
    expect(results()).not.toContain("unknown");
    expect(results()).not.toContain("east plugin needle");

    await changeSelect(container, "plugins");
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(local.mock.calls[0]![3].aborted).toBe(true);
    expect(results()).toContain("local first needle");
    expect(results()).toContain("local second needle");
    expect(results()).toContain("east plugin needle");
    expect(results()).not.toContain("local ordinary needle");
    expect(results()).not.toContain("unverified needle");

    await changeSelect(container, "instance:1");
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(local.mock.calls.at(-1)![2].taskSource).toEqual({ installationId: "site-2" });
    expect(results()).toContain("local second needle");
    expect(results()).not.toContain("Needle first title");
    expect(results()).not.toContain("east plugin needle");
    const localCount = local.mock.calls.length;
    await changeSelect(container, "instance:2");
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(local).toHaveBeenCalledTimes(localCount);
    expect(remote.mock.calls.at(-1)![2].taskSource).toEqual({ installationId: "site-1", profileKey: remoteMachineProfileKey(profile) });
    expect(results()).not.toContain("local first needle");
    const button = [...container.querySelectorAll<HTMLButtonElement>(".conversation-search-result--remote button")]
      .find(candidate => candidate.textContent?.includes("east plugin needle"));
    expect(button).toBeDefined();
    await act(async () => button!.click());
    expect(machine.onOpenMessageMatch).toHaveBeenCalledWith("remote-east", remoteHit);
    await enterQuery(container, "needle");
    await act(async () => vi.advanceTimersByTimeAsync(250));
    await rendered.rerender({ machineControl: { ...machine, liveProjectSources: [] } });
    expect(results()).not.toContain("east plugin needle");
    expect(results()).not.toContain("local first needle");
    expect(container.textContent).toContain("nav.searchSourceUnavailable");
    const reset = container.querySelector<HTMLButtonElement>(".conversation-search-filter__header button")!;
    await act(async () => reset.click());
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(local.mock.calls.at(-1)![2].taskSource).toBeUndefined();
    expect(results()).toContain("local ordinary needle");
  });

  it("inherits multiple task sources per live node without borrowing identical installations on another node", async () => {
    vi.useFakeTimers();
    const machine = remoteMachineControl();
    const local = vi.fn<SidebarProps["onSearchMessages"]>(async () => []);
    const remote = vi.fn<NonNullable<SidebarProps["onSearchRemoteMessages"]>>(async () => []);
    const rendered = await renderSidebar(local, { machineControl: machine, onSearchRemoteMessages: remote });
    const profile = machine.profiles[1]!;
    const sources = (name: string) => ["site-1", "site-2", "site-3"].map(installationId => ({
      ...rendered.snapshot.sessions[0]!, id: installationId, name: name + " needle " + installationId,
      taskSource: { extensionId: "reports", installationId }
    }));
    const snapshot = { ...rendered.snapshot, sessions: sources("local") };
    const east = { profile, epoch: remoteSearchEpochs.east, snapshot: { ...snapshot, sessions: sources("east") } };
    const currentKey = remoteMachineProfileKey(machine.activeProfile);
    const eastKey = remoteMachineProfileKey(profile);
    const sidebarOwnerLayouts = { owner: { ...DEFAULT_SIDEBAR_OWNER_LAYOUT, taskSource: [
      { profileScope: JSON.stringify(currentKey), installationId: "site-1" },
      { profileScope: JSON.stringify(currentKey), installationId: "site-2" },
      { profileScope: JSON.stringify(eastKey), installationId: "site-3" }
    ] } };
    await rendered.rerender({ snapshot, machineControl: { ...machine, liveProjectSources: [east] }, sidebarOwnerLayouts });
    await enterQuery(rendered.container, "needle");
    await act(async () => vi.advanceTimersByTimeAsync(900));
    expect(local.mock.calls.at(-1)![2].taskSource).toEqual({ installations: [{ installationId: "site-1" }, { installationId: "site-2" }] });
    expect(remote.mock.calls.at(-1)![2].taskSource).toEqual({ profileKey: eastKey, installationId: "site-3" });
    const results = () => rendered.container.querySelector(".conversation-search-popup")!.textContent!;
    expect(results()).toContain("local needle site-1");
    expect(results()).toContain("local needle site-2");
    expect(results()).not.toContain("local needle site-3");
    expect(results()).not.toContain("east needle site-1");
    await rendered.rerender({ machineControl: { ...machine, liveProjectSources: [] } });
    expect(remote.mock.calls.at(-1)![3].aborted).toBe(true);
    await changeSelect(rendered.container, "plugins");
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(local.mock.calls.at(-1)![2].taskSource).toBe("plugins");
    expect(results()).toContain("local needle site-3");
    await act(async () => rendered.container.querySelector<HTMLButtonElement>(".conversation-search-filter__header button")!.click());
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(local.mock.calls.at(-1)![2].taskSource).toEqual({ installations: [{ installationId: "site-1" }, { installationId: "site-2" }] });
    expect(results()).toContain("local needle site-1");
    expect(results()).toContain("local needle site-2");
    expect(results()).not.toContain("local needle site-3");
    await rendered.rerender({ snapshot: { ...snapshot, sessions: [snapshot.sessions[2]!] } });
    await act(async () => vi.advanceTimersByTimeAsync(900));
    expect(rendered.container.querySelector(".conversation-search-result")).toBeNull();
  });

  it("renders a live remote message result and activates its profile-qualified jump", async () => {
    vi.useFakeTimers();
    const openRemoteMessage = vi.fn();
    const remoteMatch = hit("deployment needle", "remote-event");
    const { container } = await renderSidebar(async () => [], {
      onSearchRemoteMessages: async () => [remoteSearchPage("east", [remoteMatch])],
      machineControl: { ...remoteMachineControl(), onOpenMessageMatch: openRemoteMessage }
    });
    await enterQuery(container, "needle");
    await act(async () => vi.advanceTimersByTimeAsync(250));

    const result = [...container.querySelectorAll<HTMLButtonElement>(".conversation-search-result--remote button")]
      .find((button) => button.textContent?.includes("deployment needle") === true);
    expect(result).toBeDefined();
    expect(result?.closest(".conversation-search-result--remote")?.textContent).toContain("machine.searchLive");
    await act(async () => result?.click());
    expect(openRemoteMessage).toHaveBeenCalledWith("remote-east", remoteMatch);
  });

  it("searches individually pinned tasks and members of pinned navigation projects on their own machines", async () => {
    vi.useFakeTimers();
    const machine = remoteMachineControl();
    const local = vi.fn<SidebarProps["onSearchMessages"]>(async () => []);
    const remote = vi.fn<NonNullable<SidebarProps["onSearchRemoteMessages"]>>(async () => [
      remoteSearchPage("east", [hit("pinned project needle", "pinned"), { ...hit("unrelated needle", "other"), sessionId: "other" }])
    ]);
    const rendered = await renderSidebar(local, { machineControl: machine, onSearchRemoteMessages: remote });
    const { targets: [target], sessions: [session] } = rendered.snapshot;
    const snapshot: AppSnapshot = { ...rendered.snapshot, targets: [{ ...target!, pinned: true }],
      workspaces: [{ id: "workspace-a", targetId: "target-a", name: "Project A", kind: "userProject", serverPath: "/A", trusted: true, dirty: false, entries: [] }],
      sessions: [{ ...session!, targetId: "other-target" }, { ...session!, projectId: undefined, id: "individual", pinned: true },
        { ...session!, id: "other", projectId: undefined }] };
    const source = { profile: machine.profiles[1]!, epoch: remoteSearchEpochs.east, snapshot };
    await rendered.rerender({ snapshot, machineControl: { ...machine, liveProjectSources: [source] } });
    const pinned = [...rendered.container.querySelectorAll<HTMLLabelElement>(".conversation-search-filter__projects label")]
      .find(label => label.textContent === "nav.searchPinnedOnly")!.querySelector("input")!;
    await act(async () => pinned.click());
    await enterQuery(rendered.container, "needle");
    await act(async () => vi.advanceTimersByTimeAsync(900));
    expect(local.mock.calls.map(call => call[2].sessionIds)).toEqual([["individual", "session-a"], ["individual", "session-a"]]);
    expect(remote.mock.calls.map(call => call[4])).toEqual(["pinned", "pinned"]);
    expect(rendered.container.textContent).toContain("pinned project needle");
    expect(rendered.container.textContent).not.toContain("unrelated needle");
    await rendered.rerender({ machineControl: { ...machine, liveProjectSources: [{ ...source, snapshot: { ...snapshot, targets: [] } }] } });
    expect(remote.mock.calls[0]![3].aborted).toBe(true);
    expect(rendered.container.textContent).not.toContain("pinned project needle");
  });

  it("searches the chosen remote navigation project while keeping the current node and rejects stale membership", async () => {
    vi.useFakeTimers();
    const machine = remoteMachineControl("west");
    const east = machine.profiles[1]!;
    const west = machine.profiles[2]!;
    const eastMatch = hit("east selected needle", "east-selected");
    const eastOther = { ...hit("east other needle", "east-other"), sessionId: "session-b" };
    const westMatch = hit("west selected needle", "west-selected");
    const remote = vi.fn<NonNullable<SidebarProps["onSearchRemoteMessages"]>>(async () => [
      remoteSearchPage("east", [eastMatch, eastOther]), remoteSearchPage("west", [westMatch])
    ]);
    const local = vi.fn<SidebarProps["onSearchMessages"]>(async () => []);
    const rendered = await renderSidebar(local, { onSearchRemoteMessages: remote, machineControl: machine });
    const template = rendered.snapshot;
    const base = template.sessions[0]!;
    const first = template.targets[0]!, second = { ...first, id: "target-b", name: "Project B", workspaceId: "workspace-b" };
    const workspace = (target: typeof first) => ({ id: target.workspaceId, targetId: target.id, name: target.name, kind: "userProject" as const,
      serverPath: `/${target.id}`, trusted: true, dirty: false, entries: [] });
    const eastSnapshot: AppSnapshot = { ...template,
      targets: [first, second],
      workspaces: [workspace(first), workspace(second)],
      sessions: [{ ...base, targetId: "target-b" }, { ...base, id: "session-b", projectId: "target-b", name: "Other task" }] };
    const westSnapshot: AppSnapshot = { ...template, workspaces: [workspace(first)] };
    const westSource = { profile: west, epoch: remoteSearchEpochs.west, snapshot: westSnapshot };
    await rendered.rerender({ machineControl: { ...machine, liveProjectSources: [
      { profile: east, epoch: remoteSearchEpochs.east, snapshot: eastSnapshot }, westSource
    ] } });
    const project = (label: string) => Array.from(rendered.container.querySelectorAll<HTMLLabelElement>(".conversation-search-filter__projects label"))
      .find(choice => choice.querySelector("span")?.textContent === label)?.querySelector<HTMLInputElement>("input")!;
    expect(project("Project A · east")).toBeDefined();
    expect(project("Project A · west")).toBeDefined();
    await act(async () => project("Project A · east").click());
    await enterQuery(rendered.container, "needle");
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(remote.mock.calls[0]?.[4]).toEqual([{ profileKey: remoteMachineProfileKey(east), projectId: "target-a" }]);
    expect(local).not.toHaveBeenCalled();
    expect(rendered.container.querySelector("#conversation-search-results")?.textContent).toContain("east selected needle");
    expect(rendered.container.textContent).not.toContain("east other needle");
    expect(rendered.container.textContent).not.toContain("west selected needle");

    const moved = { ...eastSnapshot, sessions: eastSnapshot.sessions.map(task => ({ ...task, projectId: "target-b" })) };
    await rendered.rerender({ machineControl: { ...machine, liveProjectSources: [
      { profile: east, epoch: remoteSearchEpochs.east, snapshot: moved }, westSource
    ] } });
    expect(remote.mock.calls[0]?.[3].aborted).toBe(true);
    expect(rendered.container.textContent).not.toContain("east selected needle");
    expect(project("Project A · east").checked).toBe(true);
    await act(async () => project("Project A · west").click());
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(remote.mock.calls[1]?.[4]).toEqual([{ profileKey: remoteMachineProfileKey(west), projectId: "target-a" }]);
    const result = [...rendered.container.querySelectorAll<HTMLButtonElement>(".conversation-search-result--remote button")]
      .find(button => button.textContent?.includes("west selected needle"));
    expect(result).toBeDefined();
    await act(async () => result?.click());
    expect(machine.onOpenMessageMatch).toHaveBeenCalledWith(west.id, westMatch);
    expect(machine.onSwitch).not.toHaveBeenCalled();
  });

  it.each(["keyword", "hybrid"] as const)("keeps keyword hits only for failed peers when %s settles first", async (first) => {
    vi.useFakeTimers();
    const keyword = deferred<readonly FederatedSessionMessageSearchOutcome[]>();
    const hybrid = deferred<readonly FederatedSessionMessageSearchOutcome[]>();
    const keywordPages = [
      remoteSearchPage("east", [hit("east keyword needle", "east-keyword")]),
      remoteSearchPage("west", [hit("west keyword needle", "west-keyword")]),
      remoteSearchPage("north", [hit("north keyword needle", "north-keyword")])
    ];
    const hybridOutcomes = [
      { ...remoteSearchSource("east"), status: "failed" as const },
      remoteSearchPage("west", [hit("west hybrid needle", "west-hybrid")]),
      remoteSearchPage("north", [])
    ];
    const { container } = await renderSidebar(async () => [], {
      onSearchRemoteMessages: (_query, mode) => mode === "keyword" ? keyword.promise : hybrid.promise,
      machineControl: remoteMachineControl("west", "north")
    });
    await enterQuery(container, "needle");
    if (first === "keyword") {
      await act(async () => vi.advanceTimersByTimeAsync(250));
      await act(async () => keyword.resolve(keywordPages));
      expect(container.textContent).toContain("east keyword needle");
      expect(container.textContent).toContain("west keyword needle");
      expect(container.textContent).toContain("north keyword needle");
      await act(async () => vi.advanceTimersByTimeAsync(650));
      await act(async () => hybrid.resolve(hybridOutcomes));
    } else {
      await act(async () => vi.advanceTimersByTimeAsync(900));
      await act(async () => hybrid.resolve(hybridOutcomes));
      expect(container.textContent).toContain("west hybrid needle");
      expect(container.textContent).not.toContain("east keyword needle");
      await act(async () => keyword.resolve(keywordPages));
    }

    expect(container.textContent).toContain("east keyword needle");
    expect(container.textContent).toContain("west hybrid needle");
    expect(container.textContent).not.toContain("west keyword needle");
    expect(container.textContent).not.toContain("north keyword needle");
    expect(container.textContent).not.toContain("nav.remoteMessageSearchFailed");
  });

  it("shows failure when neither stage succeeds for any current peer", async () => {
    vi.useFakeTimers();
    const { container } = await renderSidebar(async () => [], {
      onSearchRemoteMessages: async () => [{ ...remoteSearchSource("east"), status: "failed" }],
      machineControl: remoteMachineControl()
    });
    await enterQuery(container, "needle");
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(container.textContent).toContain("nav.searchingMessages");
    await act(async () => vi.advanceTimersByTimeAsync(650));
    expect(container.textContent).toContain("nav.remoteMessageSearchFailed");
    expect(container.textContent).not.toContain("nav.noMatchingTasks");
  });

  it("preserves the late keyword page when the whole hybrid request rejects", async () => {
    vi.useFakeTimers();
    const keyword = deferred<readonly FederatedSessionMessageSearchOutcome[]>();
    const hybrid = deferred<void>();
    const { container } = await renderSidebar(async () => [], {
      onSearchRemoteMessages: (_query, mode) => mode === "keyword" ? keyword.promise : hybrid.promise.then(() => {
        throw new Error("Remote semantic search unavailable");
      }),
      machineControl: remoteMachineControl()
    });
    await enterQuery(container, "needle");
    await act(async () => vi.advanceTimersByTimeAsync(900));
    await act(async () => keyword.resolve([remoteSearchPage("east", [hit("late keyword needle", "late-keyword")])]));
    await act(async () => hybrid.resolve(undefined));
    expect(container.textContent).toContain("late keyword needle");
    expect(container.textContent).not.toContain("nav.remoteMessageSearchFailed");
  });

  it("retires keyword content when the same online peer reconnects", async () => {
    vi.useFakeTimers();
    const control = remoteMachineControl("west");
    let originalStreamCurrent = true;
    const eastKeyword = {
      ...remoteSearchPage("east", [hit("retired keyword needle", "retired-keyword")]),
      isCurrent: () => originalStreamCurrent
    };
    const rendered = await renderSidebar(async () => [], {
      onSearchRemoteMessages: async (_query, mode) => mode === "keyword" ? [eastKeyword] : [
        { ...remoteSearchSource("east"), epoch: 4, status: "failed" },
        remoteSearchPage("west", [hit("current hybrid needle", "current-hybrid")])
      ],
      machineControl: control
    });
    await enterQuery(rendered.container, "needle");
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(rendered.container.textContent).toContain("retired keyword needle");
    originalStreamCurrent = false;
    await rendered.rerender({ machineControl: { ...control } });
    expect(rendered.container.textContent).not.toContain("retired keyword needle");
    await act(async () => vi.advanceTimersByTimeAsync(650));
    expect(rendered.container.textContent).toContain("current hybrid needle");
    expect(rendered.container.textContent).not.toContain("retired keyword needle");
  });

  it("aborts a superseded remote query and ignores its late hybrid pages", async () => {
    vi.useFakeTimers();
    const retiredHybrid = deferred<readonly FederatedSessionMessageSearchOutcome[]>();
    const onSearchRemoteMessages = vi.fn<NonNullable<SidebarProps["onSearchRemoteMessages"]>>(async (query, mode) =>
      query === "retired" && mode === "hybrid" ? retiredHybrid.promise : [remoteSearchPage("east", [hit(`${query} keyword result`, query)])]);
    const { container } = await renderSidebar(async () => [], { onSearchRemoteMessages, machineControl: remoteMachineControl() });
    await enterQuery(container, "retired");
    await act(async () => vi.advanceTimersByTimeAsync(900));
    const retiredSignal = onSearchRemoteMessages.mock.calls[1]?.[3];
    expect(retiredSignal?.aborted).toBe(false);
    await enterQuery(container, "current");
    expect(retiredSignal?.aborted).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(250));
    await act(async () => retiredHybrid.resolve([remoteSearchPage("east", [hit("retired hybrid result", "retired-hybrid")])]));
    expect(container.textContent).toContain("current keyword result");
    expect(container.textContent).not.toContain("retired hybrid result");
  });

  it("renders a live remote task that is not present in the last machine cache", async () => {
    vi.useFakeTimers();
    const match = { ...hit("needle from uncached task", "uncached-event"), sessionId: "uncached-session" };
    const control = remoteMachineControl();
    const { container } = await renderSidebar(async () => [], {
      onSearchRemoteMessages: async () => [remoteSearchPage("east", [match])],
      machineControl: { ...control, caches: [] }
    });
    await enterQuery(container, "needle");
    await act(async () => vi.advanceTimersByTimeAsync(250));

    expect(container.textContent).toContain("needle from uncached task");
    expect(container.textContent).toContain("uncached-session");
  });

  it("portals the organizer menu from both its button and sidebar blank-space context menu", async () => {
    const { container } = await renderSidebar(async () => []);
    const trigger = container.querySelector<HTMLButtonElement>(".sidebar-list-settings > button[aria-haspopup='menu']");
    if (trigger === null) throw new Error("Sidebar organizer trigger was not rendered.");
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({
      x: 220, y: 125, width: 28, height: 28, top: 125, right: 248, bottom: 153, left: 220,
      toJSON: () => ({})
    });

    await act(async () => trigger.click());
    let menu = document.body.querySelector<HTMLElement>(".sidebar-list-settings__menu");
    expect(menu).not.toBeNull();
    expect(container.contains(menu)).toBe(false);

    await act(async () => menu?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(document.activeElement).toBe(trigger);
    expect(document.body.querySelector(".sidebar-list-settings__menu")).toBeNull();

    const scrollport = container.querySelector<HTMLElement>(".sidebar__sessions");
    if (scrollport === null) throw new Error("Sidebar session scrollport was not rendered.");
    const contextMenu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 100, clientY: 470 });
    await act(async () => scrollport.dispatchEvent(contextMenu));
    menu = document.body.querySelector<HTMLElement>(".sidebar-list-settings__menu");
    expect(contextMenu.defaultPrevented).toBe(true);
    expect(menu).not.toBeNull();
    expect(container.contains(menu)).toBe(false);
  });
});

describe("Sidebar search syntax and result interactions", () => {
  it("validates platform new-window modifiers, middle-click prevention, and deep-link message anchors", () => {
    expect(isSidebarPrimaryModifier({ metaKey: true, ctrlKey: false, shiftKey: false, altKey: false }, "darwin")).toBe(true);
    expect(isSidebarPrimaryModifier({ metaKey: false, ctrlKey: true, shiftKey: false, altKey: false }, "darwin")).toBe(false);
    expect(isSidebarPrimaryModifier({ metaKey: true, ctrlKey: false, shiftKey: true, altKey: false }, "darwin")).toBe(false);
    expect(isSidebarPrimaryModifier({ metaKey: false, ctrlKey: true, shiftKey: false, altKey: false }, "other")).toBe(true);
    expect(isSidebarPrimaryModifier({ metaKey: true, ctrlKey: false, shiftKey: false, altKey: false }, "other")).toBe(false);
    expect(isSidebarPrimaryModifier({ metaKey: false, ctrlKey: true, shiftKey: false, altKey: true }, "other")).toBe(false);
    expect(isSidebarNewWindowActivation({ button: 1 }, "other")).toBe(true);
    expect(isSidebarNewWindowActivation({ button: 0, ctrlKey: true }, "other")).toBe(true);
    expect(isSidebarNewWindowActivation({ button: 0, metaKey: true }, "darwin")).toBe(true);
    expect(isSidebarNewWindowActivation({ button: 2, ctrlKey: true }, "other")).toBe(false);
    expect(resolveSidebarPlatform("darwin")).toBe("darwin");
    expect(resolveSidebarPlatform("Win32")).toBe("other");
    expect(sidebarNewWindowShortcutLabel("darwin")).toBe("⌘+click");
    expect(sidebarNewWindowShortcutLabel("other")).toBe("Ctrl+click");

    const preventDefault = vi.fn();
    preventMiddleClickAutoscroll({ button: 1, preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
    preventMiddleClickAutoscroll({ button: 0, preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();

    expect(sessionTaskLink(new URL("http://127.0.0.1:4318/"), "session-a", "remote-east", {
      messageEventId: "ev-42",
      messageId: "item-42"
    })).toBe("http://127.0.0.1:4318/#/tasks/session-a?event=ev-42&message=item-42&profile=remote-east");
    expect(buildPublicTaskLink({ sessionId: "session-a", serverId: "node-east",
      messageEventId: "ev-42",
      messageId: "item-42"
    })).toBe("joko://task/session-a?message=item-42&event=ev-42&server=node-east");
    expect(() => buildPublicTaskLink({ sessionId: "session-a", messageEventId: " bad " })).toThrow();
  });

  it("toggles Keywords mode without mutating the input text, strips + on Any, skips hybrid on explicit queries, and renders PinnedSearchChip", async () => {
    vi.useFakeTimers();
    const calls: Array<{ readonly query: string; readonly mode: "keyword" | "hybrid" }> = [];
    const onSearchMessages: SidebarProps["onSearchMessages"] = async (query, mode) => {
      calls.push({ query, mode });
      return [hit("explicit hit", "ev-1")];
    };
    const { container } = await renderSidebar(onSearchMessages);

    // Pinned only is placed above All projects and renders focusable PinnedSearchChip when active.
    const projectLabels = [...container.querySelectorAll<HTMLLabelElement>(".conversation-search-filter__projects label")];
    expect(projectLabels.slice(0, 2).map((label) => label.querySelector("span")?.textContent)).toEqual([
      "nav.searchPinnedOnly",
      "nav.searchProjectsAll"
    ]);
    await act(async () => projectLabels[0]!.querySelector("input")!.click());
    const chip = container.querySelector<HTMLButtonElement>(".conversation-search__pinned-chip");
    expect(chip).not.toBeNull();
    expect(chip?.getAttribute("aria-label")).toBe("nav.searchRemovePinned");
    await act(async () => chip!.click());
    expect(container.querySelector(".conversation-search__pinned-chip")).toBeNull();
    expect(document.activeElement).toBe(container.querySelector("#conversation-search-input"));

    // Type plain keywords, then switch Keywords menu to All keywords.
    await enterQuery(container, "alpha beta");
    const keywordsSelect = [...container.querySelectorAll<HTMLLabelElement>(".conversation-search-filter__menu label")]
      .find((label) => label.querySelector("span")?.textContent === "nav.searchKeywords")!
      .querySelector("select")!;
    const selectSetter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;
    await act(async () => {
      selectSetter.call(keywordsSelect, "all");
      keywordsSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });

    const input = container.querySelector<HTMLInputElement>("#conversation-search-input")!;
    expect(input.value).toBe("alpha beta");
    expect(container.querySelector(".conversation-search-filter__dot")).not.toBeNull();

    // Explicit query skips the 900ms hybrid stage.
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(calls).toEqual([{ query: "+ alpha beta", mode: "keyword" }]);

    // If user typed + alpha beta manually and switches Keywords back to Any, typed + is stripped so effectiveMatchAll becomes false.
    calls.length = 0;
    await enterQuery(container, "+ alpha beta");
    expect(keywordsSelect.value).toBe("all");
    await act(async () => {
      selectSetter.call(keywordsSelect, "any");
      keywordsSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(input.value).toBe("alpha beta");
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(calls).toEqual([
      { query: "alpha beta", mode: "keyword" },
      { query: "alpha beta", mode: "hybrid" }
    ]);
  });

  it("discloses partial search results when local or remote pools are capped or offline remote cache meets an explicit query", async () => {
    vi.useFakeTimers();
    const control = remoteMachineControl();
    const offlineControl = {
      ...control,
      presenceByProfile: { ...control.presenceByProfile, "remote-east": "offline" as const }
    };
    const rendered = await renderSidebar(
      async () => ({ matches: [hit("capped hit", "ev-cap")], poolCapped: true }),
      { machineControl: control, onSearchRemoteMessages: async () => [remoteSearchPage("east", [])] }
    );
    await enterQuery(rendered.container, "needle");
    await act(async () => vi.advanceTimersByTimeAsync(900));
    expect(rendered.container.querySelector(".sidebar-search__partial")?.textContent).toBe("nav.searchMatchPartial");

    await rendered.rerender({
      onSearchMessages: async () => ({ matches: [hit("exact hit", "ev-ok")], poolCapped: false }),
      machineControl: offlineControl,
      onSearchRemoteMessages: async () => []
    });
    await enterQuery(rendered.container, "+ needle");
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(rendered.container.querySelector(".sidebar-search__partial")?.textContent).toBe("nav.searchMatchPartial");
  });

  it("drags each Desktop row and nested search hit with its own server even for the same task ID", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("jokoDesktop", { platform: "win32", capabilities: ["navigation.deepLinks"] });
    try {
      const { container } = await renderSidebar(async () => [hit("local nested needle", "ev-local")], {
        machineControl: remoteMachineControl(),
        onSearchRemoteMessages: async () => [remoteSearchPage("east", [hit("remote nested needle", "ev-remote")])]
      });
      const drag = async (selector: string) => {
        const row = container.querySelector<HTMLElement>(selector)!;
        const values = new Map<string, string>();
        const event = new Event("dragstart", { bubbles: true, cancelable: true });
        Object.defineProperty(event, "dataTransfer", { value: {
          setData: (key: string, value: string) => values.set(key, value), effectAllowed: ""
        } });
        await act(async () => { row.dispatchEvent(event); });
        await act(async () => { row.dispatchEvent(new Event("dragend", { bubbles: true })); });
        return values;
      };
      const regular = await drag(".sidebar-main-view .session-row__main[data-session-id='session-a']");
      expect(regular.get(SESSION_LINK_DRAG_MIME)).toBe("joko://task/session-a?server=server-local");
      expect(regular.get("text/plain")).toBe(regular.get(SESSION_LINK_DRAG_MIME));
      expect(regular.get(SESSION_SPLIT_DRAG_TYPE)).toBe("session-a");
      await enterQuery(container, "needle");
      await act(async () => vi.advanceTimersByTimeAsync(250));
      const local = await drag(".conversation-search-result:not(.conversation-search-result--remote) .conversation-search-result__hit");
      expect(local.get(SESSION_LINK_DRAG_MIME)).toBe("joko://task/session-a?message=item-ev-local&event=ev-local&server=server-local");
      const remote = await drag(".conversation-search-result--remote .conversation-search-result__hit");
      expect(remote.has(SESSION_SPLIT_DRAG_TYPE)).toBe(false);
      expect(remote.get(SESSION_LINK_DRAG_MIME)).toBe("joko://task/session-a?message=item-ev-remote&event=ev-remote&server=server-east");
      expect(remote.get("text/plain")).toBe(remote.get(SESSION_LINK_DRAG_MIME));
      vi.stubGlobal("jokoDesktop", { platform: "win32", capabilities: [] });
      const denied = await drag(".conversation-search-result--remote .conversation-search-result__hit");
      expect(denied.has(SESSION_LINK_DRAG_MIME)).toBe(false);
      expect(denied.get("text/plain")).not.toMatch(/joko:|profile=|server=/u);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("opens local and online remote search cards, nested hits, and sidebar rows in a new window with message anchors and guards offline nodes", async () => {
    vi.useFakeTimers();
    const onOpenSessionWindow = vi.fn();
    const onNotice = vi.fn();
    const control = remoteMachineControl("west");
    const controlWithOffline = {
      ...control,
      presenceByProfile: { ...control.presenceByProfile, "remote-west": "offline" as const },
      caches: [
        control.caches[0]!,
        {
          ...control.caches[1]!,
          sessions: [{ id: "session-offline", name: "Needle offline remote", state: "idle" as const, pinned: false, archived: false, taskTags: [], lastActivityAt: 5 }]
        }
      ]
    };
    const localHit = hit("local nested needle", "ev-local");
    const remoteHit = hit("remote nested needle", "ev-remote");
    const rendered = await renderSidebar(async () => [localHit], {
      onOpenSessionWindow,
      onNotice,
      machineControl: controlWithOffline,
      onSearchRemoteMessages: async () => [remoteSearchPage("east", [remoteHit])]
    });

    // Ordinary sidebar SessionRow supports Ctrl+click and middle-click new window when no multi-selection is active.
    const ordinaryRow = rendered.container.querySelector<HTMLElement>(".sidebar-main-view .session-row__main")!;
    await act(async () => {
      ordinaryRow.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ctrlKey: true }));
    });
    expect(onOpenSessionWindow).toHaveBeenLastCalledWith(expect.objectContaining({ id: "session-a" }));

    await enterQuery(rendered.container, "needle");
    await act(async () => vi.advanceTimersByTimeAsync(250));

    // Local nested message hit Ctrl+click forwards { messageEventId, messageId }.
    const localHitBtn = [...rendered.container.querySelectorAll<HTMLButtonElement>(".conversation-search-result:not(.conversation-search-result--remote) .conversation-search-result__hit")]
      .find((btn) => btn.textContent?.includes("local nested needle"))!;
    await act(async () => {
      localHitBtn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ctrlKey: true }));
    });
    expect(onOpenSessionWindow).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "session-a" }),
      { profileId: "local", messageEventId: "ev-local", messageId: "item-ev-local" }
    );

    // Online remote nested message hit middle-click forwards { profileId, messageEventId, messageId }.
    const remoteHitBtn = [...rendered.container.querySelectorAll<HTMLButtonElement>(".conversation-search-result--remote .conversation-search-result__hit")]
      .find((btn) => btn.textContent?.includes("remote nested needle"))!;
    await act(async () => {
      remoteHitBtn.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }));
    });
    expect(onOpenSessionWindow).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "session-a" }),
      { profileId: "remote-east", messageEventId: "ev-remote", messageId: "item-ev-remote" }
    );

    // Offline remote card blocks new-window activation and reports remoteActionsUnavailable notice.
    const callCountBeforeOffline = onOpenSessionWindow.mock.calls.length;
    const offlineCardBtn = [...rendered.container.querySelectorAll<HTMLButtonElement>(".conversation-search-result--remote .conversation-search-result__session")]
      .find((btn) => btn.textContent?.includes("Needle offline remote"))!;
    await act(async () => {
      offlineCardBtn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ctrlKey: true }));
    });
    expect(onOpenSessionWindow).toHaveBeenCalledTimes(callCountBeforeOffline);
    expect(onNotice).toHaveBeenCalledWith("session.remoteActionsUnavailable");
  });

  it("supports right-click context menu on local and out-of-window remote search cards with loading, retry, inline rename, archived unpin, and sync", async () => {
    vi.useFakeTimers();
    const onRename = vi.fn();
    const onPin = vi.fn();
    const onCopyTaskLink = vi.fn();
    const onRenameRemoteSession = vi.fn(async () => undefined);
    const onPinRemoteSession = vi.fn(async () => undefined);
    const onDeleteRemoteSession = vi.fn(async () => undefined);
    const onArchiveRemoteSession = vi.fn(async () => undefined);
    let operation = false;
    const beginSessionRemoval = vi.fn<NonNullable<NonNullable<SidebarProps["machineControl"]>["beginSessionRemoval"]>>(
      (_source, session, action) => async () => ({ session,
        preflight: { clean: 0, dirty: 1, unknown: 0, gitOperationCount: operation ? 1 : 0,
          activeLeadSessionIds: [session.id], activeBoundScheduleCount: 1, activeBoundScheduleNames: ["Nightly"] },
        apply: action === "delete" ? onDeleteRemoteSession : onArchiveRemoteSession
      }));
    let readAttempt = 0;
    const firstRead = deferred<SidebarProps["snapshot"]["sessions"][number]>();
    const onReadRemoteSession = vi.fn<NonNullable<NonNullable<SidebarProps["machineControl"]>["onReadSession"]>>((_profileId, sessionId) => {
      readAttempt += 1;
      if (readAttempt === 1) return firstRead.promise;
      if (readAttempt === 2) return Promise.reject(new Error("transient read error"));
      return Promise.resolve({
        id: sessionId,
        backendId: "backend",
        targetId: "target-a",
        name: "Hydrated remote needle",
        state: "idle",
        permissionMode: "ask",
        planMode: false,
        fastMode: false,
        pinned: false,
        archived: false,
        updatedAt: 50,
        generation: 2n
      });
    });

    const control = remoteMachineControl();
    const rendered = await renderSidebar(async () => [], {
      onRename,
      onPin,
      onCopyTaskLink,
      machineControl: {
        ...control,
        onReadSession: onReadRemoteSession,
        onRenameSession: onRenameRemoteSession,
        onPinSession: onPinRemoteSession,
        liveProjectSources: [{ profile: control.profiles[1]!, epoch: 5, snapshot: emptySnapshot() }],
        beginSessionRemoval
      },
      onSearchRemoteMessages: async () => [remoteSearchPage("east", [{ ...hit("out of window needle", "ev-oow"), sessionId: "oow-session" }])]
    });
    // Make local session archived + pinned to verify unpin remains enabled and inline rename clears highlights.
    const archivedPinnedLocal = {
      ...rendered.snapshot.sessions[0]!,
      name: "Needle archived pinned",
      archived: true,
      pinned: true,
      taskTags: [{
        id: "tag-1",
        name: "Urgent",
        nameCustomized: true,
        color: "orange" as const,
        sortOrder: 0,
        revision: 1n,
        associationRevision: 1n,
        createdAt: 1,
        updatedAt: 1
      }]
    };
    await rendered.rerender({
      snapshot: { ...rendered.snapshot, sessions: [archivedPinnedLocal] }
    });
    const statusSelect = [...rendered.container.querySelectorAll<HTMLLabelElement>(".conversation-search-filter__menu label")]
      .find((label) => label.querySelector("span")?.textContent === "nav.searchStatus")!
      .querySelector("select")!;
    const selectSetter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;
    await act(async () => {
      selectSetter.call(statusSelect, "all");
      statusSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });

    await enterQuery(rendered.container, "needle");
    await act(async () => vi.advanceTimersByTimeAsync(250));

    // TaskTagDots rendered on local card.
    const localCard = rendered.container.querySelector<HTMLElement>(".conversation-search-result:not(.conversation-search-result--remote)")!;
    expect(localCard.querySelector(".task-tag-dots")).not.toBeNull();
    expect(localCard.querySelectorAll(".conversation-search-result__title mark").length).toBeGreaterThan(0);

    // Right-click local archived+pinned card -> Unpin is enabled & Rename works inline.
    await act(async () => {
      localCard.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 80, clientY: 120 }));
    });
    let menu = document.body.querySelector<HTMLElement>(".session-menu-popover")!;
    expect(menu).not.toBeNull();
    const unpinItem = [...menu.querySelectorAll<HTMLButtonElement>("[role='menuitem']")].find((item) => item.textContent?.includes("session.unpin"))!;
    expect(unpinItem).toBeDefined();
    expect(unpinItem.disabled).toBe(false);
    await act(async () => unpinItem.click());
    expect(onPin).toHaveBeenCalledWith(expect.objectContaining({ id: "session-a" }));

    // Re-open local context menu -> Rename -> Escape cancels -> Rename -> Enter commits and clears stale <mark>.
    await act(async () => {
      localCard.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 80, clientY: 120 }));
    });
    menu = document.body.querySelector<HTMLElement>(".session-menu-popover")!;
    const renameItem = [...menu.querySelectorAll<HTMLButtonElement>("[role='menuitem']")].find((item) => item.textContent?.includes("session.rename"))!;
    await act(async () => renameItem.click());
    let renameInput = localCard.querySelector<HTMLInputElement>(".session-row__rename-input")!;
    expect(renameInput).not.toBeNull();
    await act(async () => {
      renameInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(localCard.querySelector(".session-row__rename-input")).toBeNull();
    expect(onRename).not.toHaveBeenCalled();

    await act(async () => {
      localCard.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 80, clientY: 120 }));
    });
    menu = document.body.querySelector<HTMLElement>(".session-menu-popover")!;
    await act(async () => {
      [...menu.querySelectorAll<HTMLButtonElement>("[role='menuitem']")].find((item) => item.textContent?.includes("session.rename"))!.click();
    });
    renameInput = localCard.querySelector<HTMLInputElement>(".session-row__rename-input")!;
    const inputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      inputSetter.call(renameInput, "Renamed local task");
      renameInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      renameInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(onRename).toHaveBeenCalledWith(expect.objectContaining({ id: "session-a" }), "Renamed local task");
    expect(localCard.querySelectorAll(".conversation-search-result__title mark")).toHaveLength(0);

    // Out-of-window online remote card: right-click starts readRemoteSession -> shows Loading task… with writes disabled & Copy task link enabled.
    const remoteCard = [...rendered.container.querySelectorAll<HTMLElement>(".conversation-search-result--remote")]
      .find((card) => card.textContent?.includes("out of window needle"))!;
    await act(async () => {
      remoteCard.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 100, clientY: 160 }));
    });
    menu = document.body.querySelector<HTMLElement>(".session-menu-popover")!;
    expect(onReadRemoteSession).toHaveBeenCalledTimes(1);
    expect(menu.querySelector("[role='status']")?.textContent).toBe("session.loadingTask");
    const remotePinWhileLoading = [...menu.querySelectorAll<HTMLButtonElement>("[role='menuitem']")].find((item) => item.textContent?.includes("session.pin"))!;
    const remoteCopyWhileLoading = [...menu.querySelectorAll<HTMLButtonElement>("[role='menuitem']")].find((item) => item.textContent?.includes("session.copyTaskLink"))!;
    expect(remotePinWhileLoading.disabled).toBe(true);
    expect(remoteCopyWhileLoading.disabled).toBe(false);

    // Resolve first read as undefined (simulating failure) -> shows clickable Retry menuitem.
    await act(async () => firstRead.resolve(undefined as unknown as SidebarProps["snapshot"]["sessions"][number]));
    const retryBtn = [...menu.querySelectorAll<HTMLButtonElement>("[role='menuitem']")].find((item) => item.textContent === "common.retry")!;
    expect(retryBtn).toBeDefined();

    // Second attempt rejects -> Retry remains; third attempt resolves -> unlocks remote write actions and syncs title!
    await act(async () => retryBtn.click());
    expect(onReadRemoteSession).toHaveBeenCalledTimes(2);
    const retryAgainBtn = [...menu.querySelectorAll<HTMLButtonElement>("[role='menuitem']")].find((item) => item.textContent === "common.retry")!;
    await act(async () => retryAgainBtn.click());
    expect(onReadRemoteSession).toHaveBeenCalledTimes(3);
    expect(menu.querySelector("[role='status']")).toBeNull();
    expect(remoteCard.textContent).toContain("Hydrated remote needle");

    const unlockedPin = [...menu.querySelectorAll<HTMLButtonElement>("[role='menuitem']")].find((item) => item.textContent?.includes("session.pin"))!;
    expect(unlockedPin.disabled).toBe(false);
    await act(async () => unlockedPin.click());
    expect(onPinRemoteSession).toHaveBeenCalledWith("remote-east", "oow-session", true);
    expect(remoteCard.querySelector(".conversation-search-result__pin")).not.toBeNull();

    const choose = async (label: string) => {
      await act(async () => {
        remoteCard.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 100, clientY: 160 }));
      });
      const action = [...document.body.querySelectorAll<HTMLButtonElement>(".session-menu-popover [role='menuitem']")]
        .find(item => item.textContent?.includes(label))!;
      await act(async () => action.click());
    };
    const respond = async (label: string) => {
      const button = [...document.body.querySelectorAll<HTMLButtonElement>(".delete-dialog .modal__actions button")]
        .find(item => item.textContent === label)!;
      await act(async () => button.click());
    };
    await choose("session.archive");
    expect(document.body.querySelector(".delete-dialog")?.textContent).toContain("Nightly");
    await respond("common.cancel");
    expect(onArchiveRemoteSession).not.toHaveBeenCalled();

    await choose("session.delete");
    expect(beginSessionRemoval).toHaveBeenLastCalledWith(expect.objectContaining({ profile: control.profiles[1], epoch: 5 }),
      expect.objectContaining({ id: "oow-session", generation: 2n }), "delete");
    expect(document.body.querySelector(".delete-dialog")?.textContent).toContain("session.deleteActiveLeadWarning");
    expect(onDeleteRemoteSession).not.toHaveBeenCalled();
    await respond("common.cancel");
    expect(remoteCard.isConnected).toBe(true);
    await choose("session.delete");
    operation = true;
    await respond("common.delete");
    expect(onDeleteRemoteSession).not.toHaveBeenCalled();
    expect(document.body.querySelector(".delete-dialog")?.textContent).toContain("session.deleteGitOperationWarning");
    expect(remoteCard.isConnected).toBe(true);
    await respond("common.delete");
    expect(onDeleteRemoteSession).toHaveBeenCalledExactlyOnceWith(false);
    expect([...rendered.container.querySelectorAll(".conversation-search-result--remote")].some((card) => card.textContent?.includes("Hydrated remote needle"))).toBe(false);
  });

  it.each(["darwin", "win32"])("opens and focuses rail search with Cmd/Ctrl+K on %s and restores the trigger on Escape", async (platform) => {
    vi.stubGlobal("jokoDesktop", { platform, capabilities: [] });
    try {
      const onExpand = vi.fn();
      const { container } = await renderSidebar(async () => [], { mode: "rail", onExpand });
      const trigger = container.querySelector<HTMLButtonElement>("[data-rail-search-trigger='true']")!;
      const popover = "[data-conversation-search-popover='true']";
      const key = { key: "k", code: "KeyK", ctrlKey: platform === "win32", metaKey: platform === "darwin", bubbles: true, cancelable: true };
      await act(async () => trigger.focus());
      const shifted = new KeyboardEvent("keydown", { ...key, shiftKey: true });
      await act(async () => { trigger.dispatchEvent(shifted); });
      expect(shifted.defaultPrevented).toBe(false);
      expect(document.querySelector(popover)).toBeNull();

      const shortcut = new KeyboardEvent("keydown", key);
      await act(async () => { trigger.dispatchEvent(shortcut); });
      expect(shortcut.defaultPrevented).toBe(true);
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      const panel = document.querySelector<HTMLElement>(popover)!;
      await act(async () => new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve())));
      expect(document.activeElement).toBe(panel.querySelector("#conversation-search-input"));
      await pressSearchKey(panel, "Escape");
      expect(document.querySelector(popover)).toBeNull();
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      expect(document.activeElement).toBe(trigger);
      expect(onExpand).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("opens the floating rail search popover without expanding the rail and preserves drag lifecycle via rAF transparency", async () => {
    vi.useFakeTimers();
    const onExpand = vi.fn();
    const beginDragPreview = vi.fn(async () => true);
    const endDragPreview = vi.fn(async () => true);
    const openIfDroppedOutside = vi.fn(async () => ({ opened: false }));
    document.documentElement.style.setProperty("--surface-raised", "#1f1d1a");
    document.documentElement.style.setProperty("--line", "#3a352f");
    document.documentElement.style.setProperty("--text", "#f5f2eb");
    document.documentElement.style.setProperty("--text-soft", "#a8a095");
    document.documentElement.style.setProperty("--accent", "#ff9800");
    (window as unknown as { jokoDesktop?: unknown }).jokoDesktop = {
      platform: "win32",
      capabilities: ["session.windows", "navigation.deepLinks"],
      sessionWindows: {
        open: vi.fn(),
        getOwner: vi.fn(),
        beginDragPreview,
        endDragPreview,
        openIfDroppedOutside
      }
    };
    const rafCallbacks: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });

    try {
      const nestedHit = hit("rail draggable hit", "ev-rail");
      const rendered = await renderSidebar(async () => [nestedHit], {
        mode: "rail",
        onExpand,
        machineControl: remoteMachineControl()
      });

      const railSearchBtn = rendered.container.querySelector<HTMLButtonElement>("[data-rail-search-trigger='true']")!;
      expect(railSearchBtn).not.toBeNull();
      await act(async () => railSearchBtn.click());
      expect(onExpand).not.toHaveBeenCalled();

      let popover = document.body.querySelector<HTMLElement>("[data-conversation-search-popover='true']")!;
      expect(popover).not.toBeNull();

      await enterQuery(popover, "rail");
      await act(async () => vi.advanceTimersByTimeAsync(250));

      const hitBtn = popover.querySelector<HTMLButtonElement>(".conversation-search-result__hit")!;
      expect(hitBtn).not.toBeNull();
      expect(hitBtn.draggable).toBe(true);

      const dataMap = new Map<string, string>();
      const createDrag = (type: string, dropEffect: DataTransfer["dropEffect"]) => {
        const ev = new MouseEvent(type, { bubbles: true, cancelable: true });
        Object.defineProperty(ev, "dataTransfer", {
          configurable: true,
          value: {
            dropEffect,
            effectAllowed: "all",
            clearData: () => dataMap.clear(),
            setData: (mime: string, val: string) => { dataMap.set(mime, val); },
            getData: (mime: string) => dataMap.get(mime) ?? "",
            setDragImage: vi.fn()
          }
        });
        return ev;
      };

      // dragstart does NOT hide popover synchronously, then hides via rAF without unmounting.
      await act(async () => { hitBtn.dispatchEvent(createDrag("dragstart", "none")); });
      expect(beginDragPreview).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: "session-a",
        messageEventId: "ev-rail",
        messageId: "item-ev-rail"
      }));
      expect(dataMap.get(SESSION_SPLIT_DRAG_TYPE)).toBe("session-a");
      expect(dataMap.get(SESSION_LINK_DRAG_MIME)).toBe("joko://task/session-a?message=item-ev-rail&event=ev-rail&server=server-local");
      expect(popover.classList.contains("is-dragging")).toBe(false);

      await act(async () => {
        for (const cb of rafCallbacks.splice(0)) cb(16);
      });
      expect(popover.isConnected).toBe(true);
      expect(popover.classList.contains("is-dragging")).toBe(true);

      // dragend with dropEffect === "none" (cancelled or dropped outside into new window) restores open popover.
      await act(async () => { hitBtn.dispatchEvent(createDrag("dragend", "none")); });
      popover = document.body.querySelector<HTMLElement>("[data-conversation-search-popover='true']")!;
      expect(popover).not.toBeNull();
      expect(popover.classList.contains("is-dragging")).toBe(false);

      // dragstart + dragend with dropEffect === "copy" (dropped in-window) closes the popover.
      await act(async () => { hitBtn.dispatchEvent(createDrag("dragstart", "none")); });
      await act(async () => {
        for (const cb of rafCallbacks.splice(0)) cb(32);
      });
      await act(async () => { hitBtn.dispatchEvent(createDrag("dragend", "copy")); });
      expect(document.body.querySelector("[data-conversation-search-popover='true']")).toBeNull();
    } finally {
      rafSpy.mockRestore();
      document.documentElement.removeAttribute("style");
      Reflect.deleteProperty(window as unknown as Record<string, unknown>, "jokoDesktop");
    }
  });
});

async function renderSidebar(
  onSearchMessages: SidebarProps["onSearchMessages"],
  overrides: Partial<SidebarProps> = {}
): Promise<{
  readonly container: HTMLDivElement;
  readonly snapshot: SidebarProps["snapshot"];
  readonly rerender: (next: Partial<SidebarProps>) => Promise<void>;
}> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const snapshot = {
    ...emptySnapshot(),
    revision: 1n,
    server: { name: "Orchestrator", version: "test", health: "healthy" as const },
    backends: [{
      id: "backend",
      name: "Backend",
      version: "1",
      health: "healthy" as const,
      capabilities: new Map()
    }],
    targets: [{
      id: "target-a",
      backendId: "backend",
      name: "Project A",
      workspaceId: "workspace-a",
      revision: 1n,
      workspaceName: "Project A",
      trusted: true,
      pinned: false,
      archived: false
    }],
    sessions: [{
      id: "session-a",
      backendId: "backend",
      targetId: "target-a",
      projectId: "target-a",
      name: "Release task",
      state: "idle" as const,
      permissionMode: "ask" as const,
      planMode: false,
      fastMode: false,
      pinned: false,
      archived: false,
      generation: 0n,
      updatedAt: 1
    }]
  };
  const noop = vi.fn();
  const t = ((key: string) => key) as Translator;
  let currentOverrides = overrides;
  const render = async (): Promise<void> => act(async () => root.render(<Sidebar
    snapshot={snapshot}
    route={{ kind: "session" }}
    locale="en"
    messageSearchSort="relevance"
    sidebarOwnerId="owner"
    sidebarDisplayPreferences={DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences}
    sidebarOwnerLayouts={DEFAULT_UI_PREFERENCES.sidebarOwnerLayouts}
    open
    mode="expanded"
    width={320}
    searchInputRef={createRef<HTMLInputElement>()}
    t={t}
    probeRuntimeActivity={async () => false}
    onNavigate={noop}
    onNewTask={noop}
    onRename={noop}
    onPin={noop}
    onPinTarget={noop}
    onArchive={noop}
    onDelete={noop}
    onSearchMessages={onSearchMessages}
    onMessageSearchSortChange={noop}
    onSidebarDisplayPreferencesChange={noop}
    onSidebarOwnerLayoutChange={noop}
    onOpenMessageMatch={noop}
    onClose={noop}
    onHide={noop}
    onCollapse={noop}
    onExpand={noop}
    onResizePointerDown={noop}
    onResizePointerMove={noop}
    onResizePointerUp={noop}
    onResizePointerCancel={noop}
    onResizeKeyDown={noop}
    onResetWidth={noop}
    onDisconnect={noop}
    {...currentOverrides}
  />));
  await render();
  return { container, snapshot, rerender: async (next) => {
    currentOverrides = { ...currentOverrides, ...next };
    await render();
  } };
}

async function enterQuery(container: HTMLElement, value: string): Promise<void> {
  const input = container.querySelector<HTMLInputElement>("#conversation-search-input");
  if (input === null) throw new Error("Conversation search input was not rendered.");
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  if (setter === undefined) throw new Error("HTML input value setter is unavailable.");
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function pressSearchKey(container: HTMLElement, key: string): Promise<void> {
  const input = container.querySelector<HTMLInputElement>("#conversation-search-input")!;
  await act(async () => {
    input.focus();
    input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

async function lockProjectSearch(container: HTMLElement, projectName: string): Promise<void> {
  const project = [...container.querySelectorAll<HTMLElement>(".sidebar-main-view .project-group")]
    .find((candidate) => candidate.querySelector(".project-group__header")?.textContent?.includes(projectName) === true);
  const trigger = project?.querySelector<HTMLButtonElement>("[aria-label='common.more']");
  if (trigger == null) throw new Error(`Project menu ${projectName} was not rendered.`);
  await act(async () => trigger.click());
  const search = [...document.body.querySelectorAll<HTMLButtonElement>(".sidebar-project-actions-menu button")]
    .find((button) => button.textContent === "projects.search");
  if (search === undefined) throw new Error("Project search action was not rendered.");
  await act(async () => search.click());
}

async function changeSelect(container: HTMLElement, value: string): Promise<void> {
  const select = [...container.querySelectorAll<HTMLSelectElement>("select")]
    .find((candidate) => [...candidate.options].some((option) => option.value === value));
  if (select === undefined) throw new Error(`Select option ${value} was not rendered.`);
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
  if (setter === undefined) throw new Error("HTML select value setter is unavailable.");
  await act(async () => {
    setter.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function hit(snippet: string, eventId: string): SessionMessageSearchMatchView {
  return {
    sessionId: "session-a",
    eventId,
    timelineItemId: `item-${eventId}`,
    role: "assistant",
    kind: "textMessage",
    snippet,
    score: 1,
    createdAt: 1
  };
}

const remoteSearchEpochs = { east: 1, west: 2, north: 3 };
type RemotePeer = keyof typeof remoteSearchEpochs;

function remoteSearchSource(peer: RemotePeer) {
  return { profileId: `remote-${peer}`, serverId: `server-${peer}`, epoch: remoteSearchEpochs[peer], isCurrent: () => true };
}

function remoteSearchPage(peer: RemotePeer, matches: readonly SessionMessageSearchMatchView[]): FederatedSessionMessageSearchPage {
  return { ...remoteSearchSource(peer), status: "succeeded", matches };
}

function remoteMachineControl(...additionalPeers: readonly RemotePeer[]): NonNullable<SidebarProps["machineControl"]> {
  const activeProfile = { id: "local", deviceId: "device-test", serverId: "server-local", name: "Local", origin: "http://127.0.0.1:4318" };
  const peers = (["east", ...additionalPeers] as const).map((peer) => ({
    id: `remote-${peer}`,
    deviceId: "device-test",
    serverId: `server-${peer}`,
    name: peer,
    origin: `https://${peer}.example.test`
  }));
  return {
    profiles: [activeProfile, ...peers],
    activeProfile,
    presenceByProfile: { local: "current", ...Object.fromEntries(peers.map((peer) => [peer.id, "online" as const])) },
    caches: peers.map((peer) => ({
      profileId: peer.id,
      serverId: peer.serverId,
      name: peer.name,
      origin: peer.origin,
      updatedAt: 1,
      sessions: [{ id: "session-a", name: "Remote task", state: "idle", pinned: false, archived: false, taskTags: [], lastActivityAt: 1 }]
    })),
    selection: "all",
    onSelectionChange: vi.fn(),
    onRefresh: vi.fn(),
    onSwitch: vi.fn(),
    onOpenCachedSession: vi.fn(),
    onOpenMessageMatch: vi.fn()
  };
}

function deferred<T>(): Deferred<T> {
  let resolvePromise!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve;
  });
  return { promise, resolve: resolvePromise };
}
