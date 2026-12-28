// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { currentAppShortcutPlatform } from "../app-shortcuts.js";
import type { AppController } from "../controller.js";
import { deferred } from "../deferred.test-support.js";
import { mirrorIgnoredDirectories } from "../ignored-directory-preference.js";
import { DEFAULT_UI_PREFERENCES } from "../local-state.js";
import { emptySnapshot, type BackendView, type SessionView, type TargetView, type WorkspaceView } from "../model.js";
import { workspaceDocumentController } from "../workspace-document-controller.js";
import { requestWorkspaceDocumentLeave } from "../workspace-document-lifecycle.js";
import { workspaceOpenTabsStore } from "../workspace-open-tabs.js";
import { WorkspaceFilesRoute } from "./WorkspaceFilesRoute.js";
import { WORKSPACE_EXPANDED_SHOW_IGNORED_STORAGE_KEY } from "./workspace-tree-state.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

beforeEach(() => {
  if (typeof Range.prototype.getClientRects === "function") return;
  const createRange = document.createRange.bind(document);
  vi.spyOn(document, "createRange").mockImplementation(() => Object.assign(createRange(), {
    getClientRects: () => Object.assign([], { item: () => null }),
    getBoundingClientRect: () => new DOMRect()
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("WorkspaceFilesRoute leave gate", () => {
  it.each(["CSV source", "project jump"])("refocuses Files Find without rewinding the active editor match: %s", async source => {
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    const path = source === "CSV source" ? "report.csv" : "notes.txt";
    const view = { ...workspace(), id: `find-${path}` };
    const readWorkspaceFile = vi.fn<AppController["readWorkspaceFile"]>(async () => ({
      path, name: path, kind: "text", text: "first,needle\nsecond,needle\nthird,needle", revision: "r1", truncated: false
    }));
    const connected = Object.assign(controller(), { readWorkspaceFile,
      listWorkspaceEntries: async () => [{ path, name: path, kind: "file" as const, revision: "r1" }]
    });
    const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
    const input = () => host.querySelector<HTMLInputElement>("[data-doc-search-bar] input")!;
    const count = () => host.querySelector(".workspace-document-search-bar__count")?.textContent;
    const activeLine = () => host.querySelector(".cm-doc-search-active")?.closest(".cm-line")?.textContent;
    const key = async (value: string, options: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true, ...options });
      await act(async () => { (document.activeElement ?? document).dispatchEvent(event); });
      expect(event.defaultPrevented).toBe(true);
    };
    const find = async () => {
      const mac = currentAppShortcutPlatform() === "darwin";
      await key("f", { code: "KeyF", metaKey: mac, ctrlKey: !mac });
      await act(async () => { await new Promise(resolve => window.requestAnimationFrame(resolve)); });
      expect(document.activeElement).toBe(input());
    };
    const type = (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), value);
      input().dispatchEvent(new Event("input", { bubbles: true }));
    });
    try {
      const jump = source === "project jump" ? { search: "needle", line: 2 } : undefined;
      await act(async () => root.render(routeView(connected, backend(), view, path, jump)));
      expect(input()).toBeNull();
      if (jump) {
        expect(activeLine()).toContain("second");
        expect(connected.navigate).toHaveBeenCalledExactlyOnceWith({ kind: "files", sessionId: "leave-task", file: path }, { replace: true });
        await find();
      } else {
        expect(host.querySelector(".workspace-file-body__text-stage")?.hasAttribute("hidden")).toBe(true);
        await find();
        expect(host.querySelector(".workspace-file-body__text-stage")?.hasAttribute("hidden")).toBe(false);
        await type("needle");
        expect(count()).toBe("1/3");
        await key("Enter");
      }
      expect(count()).toBe("2/3");
      expect(activeLine()).toContain("second");
      input().setSelectionRange(2, 2);
      input().blur();
      await find();
      expect([input().selectionStart, input().selectionEnd]).toEqual([0, "needle".length]);
      expect(count()).toBe("2/3");
      expect(activeLine()).toContain("second");
      await key("Enter", { shiftKey: true });
      expect(count()).toBe("1/3");
      expect(activeLine()).toContain("first");
      await type("third");
      expect(count()).toBe("1/1");
      expect(activeLine()).toContain("third");
      await key("Escape");
      expect(input()).toBeNull();
      await find();
      expect(input().value).toBe("");
      expect(host.querySelector(".cm-doc-search-active")).toBeNull();
      expect(readWorkspaceFile).toHaveBeenCalledOnce();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("keeps legacy Files expansions separate from the show-ignored view across toggles and collapse all", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    const preference = "joko:workspace-files:show-ignored-directories:v1";
    const legacy = "joko.workspaceFiles.expanded.v1";
    const previous = [preference, legacy, WORKSPACE_EXPANDED_SHOW_IGNORED_STORAGE_KEY].map(key => [key, localStorage.getItem(key)] as const);
    const view = workspace();
    const saved = JSON.stringify({ version: 1, workspaces: [{ workspaceId: view.id, paths: ["docs"] }] });
    const normal = { policy: "documentTree", includeHidden: true };
    const reveal = { policy: "documentTreeShowIgnored", includeHidden: true };
    const directory = (name: string) => ({ path: name, name, kind: "directory" as const, generated: name === "node_modules" });
    const list = vi.fn<AppController["listWorkspaceEntries"]>(async (_id, parent, options) => {
      if (parent !== "") return [];
      return options?.policy === "documentTreeShowIgnored" ? [directory("docs"), directory("node_modules")] : [directory("docs")];
    });
    const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
    const row = (path: string) => host.querySelector<HTMLButtonElement>(`[data-workspace-tree-row][data-relative-path="${path}"]`);
    const click = (label: string) => act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="workspace.${label}"]`)!.click());
    try {
      localStorage.removeItem(preference);
      localStorage.removeItem(WORKSPACE_EXPANDED_SHOW_IGNORED_STORAGE_KEY);
      localStorage.setItem(legacy, saved);
      await act(async () => root.render(routeView({ ...controller(), listWorkspaceEntries: list }, backend(), view)));
      expect(row("docs")?.getAttribute("aria-expanded")).toBe("true");
      await click("showIgnoredDirectories");
      await act(async () => row("node_modules")!.click());
      expect(list).toHaveBeenCalledWith(view.id, "node_modules", reveal);
      await click("collapseFolders");
      expect(row("node_modules")?.getAttribute("aria-expanded")).toBe("false");
      expect(localStorage.getItem(legacy)).toBe(saved);
      await act(async () => row("node_modules")!.click());
      expect(localStorage.getItem(legacy)).toBe(saved);

      list.mockClear();
      await click("showIgnoredDirectories");
      expect(list.mock.calls).toEqual([[view.id, "", normal], [view.id, "docs", normal]]);
      expect(row("node_modules")).toBeNull();
      expect(row("docs")?.getAttribute("aria-expanded")).toBe("true");
      await click("collapseFolders");
      expect(row("docs")?.getAttribute("aria-expanded")).toBe("false");

      list.mockClear();
      await click("showIgnoredDirectories");
      expect(list).toHaveBeenCalledWith(view.id, "node_modules", reveal);
      expect(row("node_modules")?.getAttribute("aria-expanded")).toBe("true");
      list.mockClear();
      await click("showIgnoredDirectories");
      expect(list).toHaveBeenCalledExactlyOnceWith(view.id, "", normal);
      expect(row("docs")?.getAttribute("aria-expanded")).toBe("false");
    } finally {
      await act(async () => root.unmount());
      host.remove();
      for (const [key, value] of previous) {
        if (value === null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
      }
    }
  });

  it("reveals ignored directories on remote Files and drops a late tree when the same workspace switches nodes", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    const preference = "joko:workspace-files:show-ignored-directories:v1";
    const previous = localStorage.getItem(preference);
    localStorage.removeItem(preference);
    const ssh: WorkspaceView = { ...workspace(), remoteWorkspace: {
      kind: "ssh", hostId: "ssh-host", hostTargetId: "ssh-target", workspaceRoot: "/project"
    } };
    const peer: WorkspaceView = { ...ssh, remoteWorkspace: {
      kind: "device_peer", controllerDeviceId: "owner", targetDeviceId: "peer", workspaceRoot: "/project"
    } };
    const directory = (name: string) => ({ path: name, name, kind: "directory" as const, generated: true });
    let finishSsh!: () => void;
    const sshList = vi.fn<AppController["listWorkspaceEntries"]>(async (_id, _parent, options) => {
      if (options?.policy !== "documentTreeShowIgnored") return [];
      await new Promise<void>(resolve => { finishSsh = resolve; });
      return [directory("node_modules")];
    });
    const peerList = vi.fn<AppController["listWorkspaceEntries"]>(async (_id, _parent, options) =>
      options?.policy === "documentTreeShowIgnored" ? [directory("build")] : []);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const toggle = () => host.querySelector<HTMLButtonElement>('button[aria-label="workspace.showIgnoredDirectories"]')!;
    const row = (path: string) => host.querySelector(`[data-workspace-tree-row][data-relative-path="${path}"]`);
    try {
      await act(async () => root.render(routeView({ ...controller(), listWorkspaceEntries: sshList }, backend(), ssh)));
      expect(toggle().getAttribute("aria-pressed")).toBe("false");
      expect(sshList).toHaveBeenCalledWith(ssh.id, "", { policy: "documentTree", includeHidden: true });
      await act(async () => toggle().click());
      expect(sshList).toHaveBeenCalledWith(ssh.id, "", { policy: "documentTreeShowIgnored", includeHidden: true });
      expect(localStorage.getItem(preference)).toBe("true");

      await act(async () => root.render(routeView({ ...controller(), listWorkspaceEntries: peerList }, backend(), peer)));
      expect(peerList).toHaveBeenCalledWith(peer.id, "", { policy: "documentTreeShowIgnored", includeHidden: true });
      expect(toggle().getAttribute("aria-pressed")).toBe("true");
      expect(row("build")).not.toBeNull();
      await act(async () => finishSsh());
      expect(row("node_modules")).toBeNull();
      expect(row("build")).not.toBeNull();
      await act(async () => toggle().click());
      expect(peerList).toHaveBeenCalledWith(peer.id, "", { policy: "documentTree", includeHidden: true });
      expect(row("build")).toBeNull();
      expect(toggle().getAttribute("aria-pressed")).toBe("false");
    } finally {
      await act(async () => root.unmount());
      host.remove();
      if (previous === null) localStorage.removeItem(preference);
      else localStorage.setItem(preference, previous);
    }
  });

  it("drops the Files XLSX table and metadata on same-id remote rebind even when file revisions match", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    const path = "balances.xlsx";
    const metadata = { path, name: path, kind: "binary" as const, revision: "same", byteSize: 1024, truncated: false };
    const pending = deferred<typeof metadata>();
    const ssh: WorkspaceView = { ...workspace(), id: "workbook", remoteWorkspace: {
      kind: "ssh", hostId: "ssh-host", hostTargetId: "ssh-target", workspaceRoot: "/project"
    } };
    const peer: WorkspaceView = { ...ssh, remoteWorkspace: {
      kind: "device_peer", controllerDeviceId: "owner", targetDeviceId: "peer", workspaceRoot: "/project"
    } };
    const reader = (value: string) => vi.fn<AppController["readWorkspaceSpreadsheetPreview"]>(async () => ({
      path, name: path, sheetNames: ["Report"], sheetIndex: 0, sheetName: "Report",
      rows: [["Source"], [value]], totalRows: 2, totalColumns: 1, truncatedRows: false, truncatedColumns: false
    }));
    const fromSsh = reader("SSH data"), fromPeer = reader("Peer data");
    const base = { ...controller(), listWorkspaceEntries: async () => [] };
    const before = { ...base, readWorkspaceFile: async () => metadata, readWorkspaceSpreadsheetPreview: fromSsh };
    const after = { ...base, readWorkspaceFile: () => pending.promise, readWorkspaceSpreadsheetPreview: fromPeer };
    const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
    try {
      await act(async () => root.render(routeView(before, backend(), ssh, path)));
      expect(host.querySelector("tbody")?.textContent).toContain("SSH data");
      expect(fromSsh).toHaveBeenCalledExactlyOnceWith(ssh.id, path, { sheetIndex: 0 }, expect.any(AbortSignal));
      const originalSignal = fromSsh.mock.calls[0]?.[3];
      expect(originalSignal?.aborted).toBe(false);
      await act(async () => root.render(routeView(before, backend(), { ...ssh, revision: "tree-only" }, path)));
      expect(fromSsh).toHaveBeenCalledTimes(1);

      await act(async () => root.render(routeView(after, backend(), peer, path)));
      expect(originalSignal?.aborted).toBe(true);
      expect(host.querySelector("table")).toBeNull();
      expect(host.querySelector(".workspace-file-body__download")).toBeNull();
      expect(fromPeer).not.toHaveBeenCalled();
      await act(async () => pending.resolve(metadata));
      expect(fromPeer).toHaveBeenCalledExactlyOnceWith(peer.id, path, { sheetIndex: 0 }, expect.any(AbortSignal));
      expect(host.querySelector("tbody")?.textContent).toContain("Peer data");
      expect(host.textContent).not.toContain("SSH data");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("scopes a warm filename filter to its node and device before the next node's first watch event", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    const view = { ...workspace(), id: "workspace-local" };
    const index = (path: string) => ({ paths: [path], truncated: false, revision: path });
    const listA = vi.fn<AppController["listWorkspaceFiles"]>(async () => index("a-only.md"));
    let finishB!: (result: ReturnType<typeof index>) => void;
    const listB = vi.fn<AppController["listWorkspaceFiles"]>(() => new Promise(resolve => { finishB = resolve; }));
    const owner = (serverId: string, listWorkspaceFiles: AppController["listWorkspaceFiles"]): AppController => {
      const base = controller();
      return { ...base, state: { ...base.state, activeProfile: {
        id: `profile-${serverId}`, deviceId: `device-${serverId}`, serverId, name: serverId, origin: "http://127.0.0.1"
      } }, listWorkspaceEntries: async () => [], listWorkspaceFiles };
    };
    const nodeA = owner("node-a", listA), nodeB = owner("node-b", listB);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const filter = () => act(async () => {
      const input = host.querySelector<HTMLInputElement>('input[aria-label="workspace.filterFiles"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "only");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    try {
      await act(async () => root.render(routeView(nodeA, backend(), view)));
      expect(listA).not.toHaveBeenCalled();
      await filter();
      expect(host.textContent).toContain("a-only.md");
      await act(async () => root.render(null));

      await act(async () => root.render(routeView(nodeB, backend(), view)));
      await filter();
      expect(listB).toHaveBeenCalledExactlyOnceWith(view.id, expect.any(AbortSignal));
      expect(host.textContent).not.toContain("a-only.md");
      await act(async () => finishB(index("b-only.md")));
      expect(host.textContent).toContain("b-only.md");
      await act(async () => root.render(null));

      await act(async () => root.render(routeView(nodeA, backend(), view)));
      await filter();
      expect(listA).toHaveBeenCalledTimes(1);
      expect(host.textContent).toContain("a-only.md");
      expect(host.textContent).not.toContain("b-only.md");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("reruns an already settled Files search against the rebound workspace", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("workspace-files-search-results") ? 400 : 24;
    });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(480);
    vi.useFakeTimers();
    const streamWorkspaceSearch = vi.fn<AppController["streamWorkspaceSearch"]>(async function* () {
      yield { kind: "end" as const, truncated: false, totalMatches: 0, totalFiles: 0, revision: "new" };
    }).mockImplementationOnce(async function* () {
      yield { kind: "match" as const, match: { path: "report.txt", line: 1, preview: "needle_A from the old root", submatches: [], revision: "old",
        range: { startByte: 0, endByte: 8, startLine: 1, endLine: 1, startColumn: 1, endColumn: 9 } } };
      yield { kind: "end" as const, truncated: false, totalMatches: 1, totalFiles: 1, revision: "old" };
    });
    const connected = Object.assign(controller(), { listWorkspaceEntries: vi.fn(async () => []), streamWorkspaceSearch });
    const original = workspace();
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(routeView(connected)));
      await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="workspace.search"]')!.click());
      const search = host.querySelector<HTMLInputElement>('input[aria-label="workspace.searchPlaceholder"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "needle_A");
        search.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      expect(host.textContent).toContain("needle_A from the old root");
      await act(async () => root.render(routeView(connected, backend(), { ...original,
        remoteWorkspace: { kind: "ssh", hostId: "ssh-host", hostTargetId: "ssh-target", workspaceRoot: "/project" }
      })));
      expect(search.value).toBe("needle_A");
      expect(host.textContent).not.toContain("needle_A from the old root");
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      expect(streamWorkspaceSearch).toHaveBeenCalledTimes(2);
      expect(streamWorkspaceSearch).toHaveBeenLastCalledWith(original.id, "needle_A", false, expect.any(AbortSignal));
      expect(host.textContent).toContain("workspace.noMatches");
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.useRealTimers();
    }
  });

  it.each(["cancel", "abort", "unmount"] as const)("retires a dirty-document prompt after %s without saving or discarding", async outcome => {
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    const save = vi.fn(async () => true);
    const discard = vi.fn();
    const focus = vi.fn();
    const onCancel = vi.fn();
    const dirty = { current: true };
    const registration = workspaceDocumentController.register({
      identity: { sessionId: "leave-task", workspaceId: "leave-workspace", path: "src/dirty.ts" },
      isDirty: () => dirty.current,
      save,
      discard,
      focus
    });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const owner = new AbortController();
    let leave!: Promise<boolean>;
    try {
      await act(async () => root.render(routeView(controller())));

      await act(async () => {
        leave = requestWorkspaceDocumentLeave({ reason: "route-change", signal: owner.signal, onCancel });
        await Promise.resolve();
      });
      const dialog = document.body.querySelector('[role="dialog"][aria-modal="true"]');
      expect(dialog).not.toBeNull();
      await act(async () => {
        if (outcome === "cancel") dialog!.querySelector<HTMLButtonElement>("[data-leave-cancel]")!.click();
        else if (outcome === "abort") owner.abort();
        else root.render(null);
      });

      await expect(leave).resolves.toBe(false);
      await vi.waitFor(() => expect(document.body.querySelector('[role="dialog"][aria-modal="true"]')).toBeNull());
      expect(save).not.toHaveBeenCalled();
      expect(discard).not.toHaveBeenCalled();
      expect(focus).toHaveBeenCalledTimes(outcome === "abort" ? 0 : 1);
      expect(onCancel).toHaveBeenCalledTimes(outcome === "cancel" ? 1 : 0);
      expect(dirty.current).toBe(true);
    } finally {
      registration.unregister();
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("submits the confirmed file revision even when the same path now lists a different file", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    const path = "report.txt";
    const file = { path, name: path, kind: "file" as const, revision: "original-revision" };
    const listWorkspaceEntries = vi.fn(async () => [file]);
    const deleteWorkspaceEntry = vi.fn(async () => { throw new Error("The file revision changed."); });
    const connected = Object.assign(controller(), { listWorkspaceEntries, deleteWorkspaceEntry });
    const writable = backend();
    const capabilities = new Map(writable.capabilities);
    capabilities.set("workspace.files.write", { name: "workspace.files.write", supported: true, options: [] });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(routeView(connected, { ...writable, capabilities })));
      const row = host.querySelector(`[data-relative-path="${path}"]`);
      expect(row).not.toBeNull();
      await act(async () => row!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
      const remove = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
        .find((button) => button.textContent === "common.delete");
      expect(remove).toBeDefined();
      await act(async () => remove!.click());
      const confirm = document.querySelector<HTMLButtonElement>('[role="dialog"] button[data-confirm]');
      expect(confirm).not.toBeNull();
      listWorkspaceEntries.mockResolvedValue([{ ...file, revision: "replacement-revision" }]);

      await act(async () => confirm!.click());
      expect(deleteWorkspaceEntry).toHaveBeenCalledExactlyOnceWith({ workspaceId: "leave-workspace", path,
        expectedRevision: "original-revision", confirmRecursive: false });
      expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toBe("workspace.actionFailed");
      expect(host.querySelector(`[data-relative-path="${path}"]`)).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("renames the original tab without replacing a later file selection", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    const view = { ...workspace(), id: "rename-workspace" };
    const first = { path: "original.txt", name: "original.txt", kind: "file" as const, revision: "original-revision" };
    const second = { ...first, path: "other.txt", name: "other.txt", revision: "other-revision" };
    const destinationPath = "renamed.txt";
    const listWorkspaceEntries = vi.fn(async () => [first, second]);
    let finishMove!: () => void;
    const moveWorkspaceEntry = vi.fn<AppController["moveWorkspaceEntry"]>(() => new Promise(resolve => { finishMove = resolve; }));
    const readWorkspaceFile = vi.fn<AppController["readWorkspaceFile"]>(async (_id, path) => ({
      path, name: path, kind: "text", text: `Contents of ${path}`, revision: `${path}-revision`, truncated: false
    }));
    const connected = Object.assign(controller(), { listWorkspaceEntries, moveWorkspaceEntry, readWorkspaceFile });
    const base = backend();
    const capabilities = new Map(base.capabilities);
    capabilities.set("workspace.files.write", { name: "workspace.files.write", supported: true, options: [] });
    const writable = { ...base, capabilities };
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(routeView(connected, writable, view, first.path)));
      await act(async () => host.querySelector(`[data-relative-path="${first.path}"]`)!
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
      const rename = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
        .find(button => button.textContent === "workspace.rename")!;
      await act(async () => rename.click());
      const input = host.querySelector<HTMLInputElement>('input[aria-label="workspace.rename"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, destinationPath);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
      expect(moveWorkspaceEntry).toHaveBeenCalledExactlyOnceWith({ workspaceId: view.id, sourcePath: first.path,
        destinationPath, expectedRevision: first.revision });

      await act(async () => host.querySelector<HTMLButtonElement>(`[data-relative-path="${second.path}"]`)!.click());
      expect(connected.navigate).toHaveBeenCalledExactlyOnceWith({ kind: "files", sessionId: "leave-task", file: second.path }, { replace: true });
      await act(async () => root.render(routeView(connected, writable, view, second.path)));
      expect(readWorkspaceFile).toHaveBeenLastCalledWith(view.id, second.path);

      listWorkspaceEntries.mockResolvedValue([{ ...first, path: destinationPath, name: destinationPath }, second]);
      await act(async () => finishMove());
      expect(connected.navigate).toHaveBeenCalledTimes(1);
      expect(workspaceOpenTabsStore.getTabs(view.id)).toEqual([destinationPath, second.path]);
      expect(readWorkspaceFile).toHaveBeenLastCalledWith(view.id, second.path);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("closes the deleted file's tab without navigating back after leaving Files", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    const view = { ...workspace(), id: "delete-workspace" };
    const file = { path: "original.txt", name: "original.txt", kind: "file" as const, revision: "original-revision" };
    const listWorkspaceEntries = vi.fn(async () => [file]);
    let finishDelete!: () => void;
    const deleteWorkspaceEntry = vi.fn<AppController["deleteWorkspaceEntry"]>(() => new Promise(resolve => { finishDelete = resolve; }));
    const connected = Object.assign(controller(), { listWorkspaceEntries, deleteWorkspaceEntry,
      readWorkspaceFile: async () => ({ ...file, kind: "text", text: "Original contents", truncated: false }) });
    const base = backend();
    const capabilities = new Map(base.capabilities);
    capabilities.set("workspace.files.write", { name: "workspace.files.write", supported: true, options: [] });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(routeView(connected, { ...base, capabilities }, view, file.path)));
      await act(async () => host.querySelector(`[data-relative-path="${file.path}"]`)!
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
      const remove = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(button => button.textContent === "common.delete")!;
      await act(async () => remove.click());
      await act(async () => document.querySelector<HTMLButtonElement>('[role="dialog"] button[data-confirm]')!.click());
      expect(deleteWorkspaceEntry).toHaveBeenCalledExactlyOnceWith({ workspaceId: view.id, path: file.path, expectedRevision: file.revision, confirmRecursive: false });
      expect(workspaceOpenTabsStore.getTabs(view.id)).toEqual([file.path]);
      await act(async () => root.render(null));
      listWorkspaceEntries.mockResolvedValue([]);
      await act(async () => finishDelete());
      expect(workspaceOpenTabsStore.getTabs(view.id)).toEqual([]);
      expect(connected.navigate).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

function routeView(controller: AppController, backendView = backend(), selectedWorkspace = workspace(), file?: string, jump?: { search: string; line: number }) {
  return <WorkspaceFilesRoute controller={controller} route={{ kind: "files", sessionId: "leave-task", ...(file === undefined ? {} : { file }), ...jump }}
    session={session()} target={target()} backend={backendView} workspace={selectedWorkspace} sessions={[session()]}
    chatPane={null} t={(key) => key} onError={vi.fn()} onArchiveSession={vi.fn()}
    navigation={{
      open: true, mode: "expanded", width: 320,
      onCloseDrawer: vi.fn(), onHide: vi.fn(), onCollapse: vi.fn(), onExpand: vi.fn(), onResizePointerDown: vi.fn(),
      onResizePointerMove: vi.fn(), onResizePointerUp: vi.fn(), onResizePointerCancel: vi.fn(),
      onResizeKeyDown: vi.fn(), onResetWidth: vi.fn(), onDisconnect: vi.fn()
    }} />;
}

function controller(): AppController {
  return {
    state: {
      ready: true,
      connectionState: "connected",
      profiles: [],
      machineCaches: [],
      machinePresenceByProfile: {},
      discoveredNodes: [],
      discoveryState: "idle",
      managedOrchestratorStatus: undefined,
      automaticConnectionAvailable: false,
      snapshot: emptySnapshot(),
      route: { kind: "files", sessionId: "leave-task" },
      preferences: DEFAULT_UI_PREFERENCES,
      extensionNotifications: []
    },
    navigate: vi.fn(),
    setShowIgnoredDirectories: async (enabled: boolean) => mirrorIgnoredDirectories(enabled),
    probeRuntimeActivity: vi.fn(async () => false)
  } as unknown as AppController;
}

function session(): SessionView {
  return {
    id: "leave-task",
    backendId: "leave-backend",
    targetId: "leave-target",
    name: "Leave task",
    state: "idle",
    pinned: false,
    archived: false,
    generation: 1n,
    fastMode: false,
    permissionMode: "ask",
    planMode: false,
    updatedAt: 1
  };
}

function target(): TargetView {
  return {
    id: "leave-target",
    backendId: "leave-backend",
    name: "Leave project",
    workspaceId: "leave-workspace",
    revision: 1n,
    workspaceName: "Leave workspace",
    trusted: true,
    pinned: false,
    archived: false
  };
}

function backend(): BackendView {
  return {
    id: "leave-backend",
    name: "Leave backend",
    version: "1",
    health: "healthy",
    capabilities: new Map([
      ["workspace.files", { name: "workspace.files", supported: true, options: [] }]
    ])
  };
}

function workspace(): WorkspaceView {
  return {
    id: "leave-workspace",
    targetId: "leave-target",
    name: "Leave workspace",
    kind: "userProject",
    serverPath: "C:/leave",
    trusted: true,
    dirty: false,
    entries: []
  };
}
